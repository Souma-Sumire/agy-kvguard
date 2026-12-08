import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  MAX_CHUNK_BYTES,
  RRF_K,
  SNIPPET_MAX_BYTES,
  extractShortCjkQueryTerms,
  sanitizeFtsQuery,
  sanitizeTrigramQuery,
  truncateUtf8Bytes
} from "./schema.js";

const SNIPPET_HEAD_ELLIPSIS = "... [excerpt]\n";
const SNIPPET_TAIL_ELLIPSIS = "\n...";
const SNIPPET_TOKEN_RE =
  /[a-zA-Z0-9_]+(?:-[a-zA-Z0-9_]+)*|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]{2,}/g;

function asciiLower(str) {
  return str.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function alignUtf8Start(buf, pos) {
  let i = Math.max(0, Math.min(buf.length, pos));
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i += 1;
  return i;
}

function alignUtf8End(buf, pos) {
  let i = Math.max(0, Math.min(buf.length, pos));
  if (i >= buf.length) return buf.length;
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1;
  return i;
}

/**
 * Extract a UTF-8-safe snippet centered around the densest query match in `body`
 * along with explicit head/tail truncation metadata so callers can hoist a single
 * expansion hint instead of repeating it per hit.
 */
export function extractMatchCenteredSnippetWithMeta(body, queryList, maxBytes = SNIPPET_MAX_BYTES) {
  const raw = typeof body === "string" ? body : String(body || "");
  if (!raw) return { snippet: "", truncated: false, headTruncated: false, tailTruncated: false };
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : SNIPPET_MAX_BYTES;
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= limit) return { snippet: raw, truncated: false, headTruncated: false, tailTruncated: false };

  const headBytes = Buffer.byteLength(SNIPPET_HEAD_ELLIPSIS, "utf8");
  const tailBytes = Buffer.byteLength(SNIPPET_TAIL_ELLIPSIS, "utf8");
  if (limit <= tailBytes + 16) {
    return { snippet: truncateUtf8Bytes(raw, limit), truncated: true, headTruncated: false, tailTruncated: true };
  }
  const queries = Array.isArray(queryList) ? queryList : typeof queryList === "string" ? [queryList] : [];

  const exactSet = new Set();
  const stemSet = new Set();
  for (const q of queries) {
    if (typeof q !== "string") continue;
    const trimmed = q.trim();
    if (!trimmed) continue;
    const loweredPhrase = asciiLower(trimmed);
    if (loweredPhrase.length >= 2) exactSet.add(loweredPhrase);
    const toks = trimmed.match(SNIPPET_TOKEN_RE);
    if (toks) {
      for (const tok of toks) {
        const lt = asciiLower(tok);
        if (lt.length >= 2) exactSet.add(lt);
        if (/^[a-z]{5,}$/.test(lt)) {
          stemSet.add(lt.slice(0, Math.max(4, lt.length - 3)));
        }
      }
    }
  }

  const exactTerms = Array.from(exactSet)
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
    .slice(0, 32);
  const stemTerms = Array.from(stemSet)
    .filter((s) => !exactSet.has(s))
    .sort((a, b) => b.length - a.length || (a < b ? -1 : 1))
    .slice(0, 16);

  const haystack = asciiLower(raw);
  const collectHits = (terms) => {
    const hits = [];
    for (let termIdx = 0; termIdx < terms.length; termIdx++) {
      const term = terms[termIdx];
      let from = 0;
      let count = 0;
      while (count < 6 && hits.length < 64) {
        const idx = haystack.indexOf(term, from);
        if (idx === -1) break;
        hits.push({ pos: idx, len: term.length, termIdx });
        from = idx + Math.max(1, term.length);
        count += 1;
      }
    }
    return hits;
  };

  let matches = collectHits(exactTerms);
  if (matches.length === 0 && stemTerms.length > 0) {
    matches = collectHits(stemTerms);
  }

  if (matches.length === 0) {
    return {
      snippet: truncateUtf8Bytes(raw, Math.max(0, limit - tailBytes)) + SNIPPET_TAIL_ELLIPSIS,
      truncated: true,
      headTruncated: false,
      tailTruncated: true
    };
  }

  // Pick anchor position covering the most distinct matched terms inside ~limit chars
  let best = matches[0];
  let bestDistinct = 0;
  const approxSpan = Math.max(200, Math.min(1200, limit));
  const leadChars = Math.floor(approxSpan * 0.3);
  const trailChars = approxSpan - leadChars;
  for (const cand of matches) {
    const lo = cand.pos - leadChars;
    const hi = cand.pos + trailChars;
    const distinct = new Set();
    for (const m of matches) {
      if (m.pos >= lo && m.pos <= hi) distinct.add(m.termIdx);
    }
    if (
      distinct.size > bestDistinct ||
      (distinct.size === bestDistinct && cand.len > best.len) ||
      (distinct.size === bestDistinct && cand.len === best.len && cand.pos < best.pos)
    ) {
      bestDistinct = distinct.size;
      best = cand;
    }
  }

  const anchorByte = Buffer.byteLength(raw.slice(0, best.pos), "utf8");
  const anchorEndByte = anchorByte + Buffer.byteLength(raw.slice(best.pos, best.pos + best.len), "utf8");
  const headOnlyBudget = Math.max(1, limit - tailBytes);

  let winStart = 0;
  if (anchorByte > Math.floor(headOnlyBudget * 0.65) && limit > headBytes + tailBytes + 16) {
    const innerBudget = Math.max(1, limit - headBytes - tailBytes);
    const leadBytes = Math.floor(innerBudget * 0.3);
    winStart = alignUtf8Start(buf, Math.max(0, anchorByte - leadBytes));
    // Snap forward to a newline when close, without crossing anchorByte
    const snapHi = Math.min(anchorByte, winStart + 80);
    for (let i = winStart; i < snapHi; i++) {
      if (buf[i] === 0x0a) {
        const nextStart = alignUtf8Start(buf, i + 1);
        if (nextStart <= anchorByte) winStart = nextStart;
        break;
      }
    }
  }

  const hasHead = winStart > 0;
  const maxWithoutTail = Math.max(1, limit - (hasHead ? headBytes : 0));
  const maxWithTail = Math.max(1, limit - (hasHead ? headBytes : 0) - tailBytes);

  let winEnd;
  let hasTail;
  if (buf.length - winStart <= maxWithoutTail) {
    winEnd = buf.length;
    hasTail = false;
  } else {
    hasTail = true;
    winEnd = alignUtf8End(buf, Math.min(buf.length, winStart + maxWithTail));
    // Snap backward to a newline when close, without cutting the matched term itself
    const minEnd = Math.min(winEnd, Math.max(winStart + Math.min(64, maxWithTail), anchorEndByte));
    const snapLo = Math.max(minEnd, winEnd - 80);
    for (let i = winEnd - 1; i >= snapLo; i--) {
      if (buf[i] === 0x0a) {
        winEnd = i;
        break;
      }
    }
    if (winEnd <= winStart) {
      winEnd = alignUtf8End(buf, Math.min(buf.length, winStart + maxWithTail));
    }
  }

  const sliceText = buf.subarray(winStart, winEnd).toString("utf8");
  const out = `${hasHead ? SNIPPET_HEAD_ELLIPSIS : ""}${sliceText}${hasTail ? SNIPPET_TAIL_ELLIPSIS : ""}`;
  if (Buffer.byteLength(out, "utf8") <= limit) {
    return {
      snippet: out,
      truncated: Boolean(hasHead || hasTail),
      headTruncated: Boolean(hasHead),
      tailTruncated: Boolean(hasTail)
    };
  }
  const fallback =
    limit > tailBytes
      ? truncateUtf8Bytes(raw, limit - tailBytes) + SNIPPET_TAIL_ELLIPSIS
      : truncateUtf8Bytes(raw, limit);
  return { snippet: fallback, truncated: true, headTruncated: false, tailTruncated: true };
}

/**
 * Extract a UTF-8-safe snippet centered around the densest query match in `body`
 * instead of blindly head-truncating 4 KB chunks at byte 0.
 */
export function extractMatchCenteredSnippet(body, queryList, maxBytes = SNIPPET_MAX_BYTES) {
  return extractMatchCenteredSnippetWithMeta(body, queryList, maxBytes).snippet;
}

function computeWorkspaceMemorySessionIds(worktree) {
  if (typeof worktree !== "string" || !worktree.trim()) return [];
  const raw = worktree.trim();
  const candidates = new Set();
  const addPath = (p) => {
    if (!p) return;
    const norm = process.platform === "win32" ? p.toLowerCase() : p;
    const hash12 = createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 12);
    candidates.add(`memory:${hash12}`);
  };
  try {
    const resolved = path.resolve(raw);
    addPath(resolved);
    try {
      let real =
        typeof fs.realpathSync.native === "function"
          ? fs.realpathSync.native(resolved)
          : fs.realpathSync(resolved);
      if (process.platform === "win32") {
        const m = real.match(/^\\\\\?\\([a-zA-Z]:\\.*)$/);
        if (m) real = m[1];
      }
      addPath(real);
    } catch {}
  } catch {
    addPath(raw);
  }
  return Array.from(candidates);
}

function parseMarkdownHeadingLinear(line) {
  if (!line || line.length > 1024 || line.charCodeAt(0) !== 0x23) return null;
  let hashes = 0;
  while (hashes < line.length && hashes <= 6 && line.charCodeAt(hashes) === 0x23) {
    hashes += 1;
  }
  if (hashes < 1 || hashes > 6 || hashes >= line.length) return null;
  const after = line.charCodeAt(hashes);
  if (after !== 0x20 && after !== 0x09) return null;
  let start = hashes + 1;
  while (start < line.length && (line.charCodeAt(start) === 0x20 || line.charCodeAt(start) === 0x09)) {
    start += 1;
  }
  let end = line.length;
  while (end > start && (line.charCodeAt(end - 1) === 0x20 || line.charCodeAt(end - 1) === 0x09)) {
    end -= 1;
  }
  let hashEnd = end;
  while (hashEnd > start && line.charCodeAt(hashEnd - 1) === 0x23) {
    hashEnd -= 1;
  }
  if (hashEnd < end && (hashEnd === start || line.charCodeAt(hashEnd - 1) === 0x20 || line.charCodeAt(hashEnd - 1) === 0x09)) {
    end = hashEnd;
    while (end > start && (line.charCodeAt(end - 1) === 0x20 || line.charCodeAt(end - 1) === 0x09)) {
      end -= 1;
    }
  }
  if (end <= start) return null;
  return { level: hashes, text: line.slice(start, end) };
}

export function normalizeWorktreePathForMatch(p, platform = process.platform) {
  if (typeof p !== "string") return "";
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    const stripped = trimmed.replace(/[\\/]+$/, "").replace(/\\/g, "/");
    return stripped.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  }
  const stripped = trimmed.replace(/\/+$/, "");
  return !stripped && trimmed.startsWith("/") ? "/" : stripped;
}

function worktreeMatchExpr(column = "worktree", platform = process.platform) {
  if (platform === "win32") {
    return `lower(replace(rtrim(${column}, '/\\'), '\\', '/')) = ?`;
  }
  return `(CASE WHEN rtrim(${column}, '/') = '' AND ${column} != '' THEN '/' ELSE rtrim(${column}, '/') END) = ?`;
}

export class FtsMethods {
  // Older MCP clients stored anonymous data under one shared ID. Only these rows
  // carry a per-operation worktree; the shared checkpoint and caches can be mixed.
  adoptLegacyWorkspaceData(worktree, sessionId) {
    this.open();
    const normWt = normalizeWorktreePathForMatch(worktree);
    const match = `session_id = 'default' AND ${worktreeMatchExpr("worktree")}`;
    const sources = "SELECT id FROM sources WHERE " + match;
    const hasSources = this.db.prepare(sources + " LIMIT 1").get(normWt);
    const hasEvents = this.db.prepare("SELECT 1 FROM events WHERE " + match + " LIMIT 1").get(normWt);
    if (!hasSources && !hasEvents) return;
    this._withWriteTx(() => {
      if (hasSources) {
        this.db.prepare("UPDATE chunks SET session_id = ? WHERE " + match).run(sessionId, normWt);
        this.db.prepare("UPDATE chunks_tri SET session_id = ? WHERE session_id = 'default' AND source_id IN (" + sources + ")").run(sessionId, normWt);
        this.db.prepare("UPDATE sources SET session_id = ? WHERE " + match).run(sessionId, normWt);
      }
      this.db.prepare("UPDATE events SET session_id = ? WHERE " + match).run(sessionId, normWt);
    });
  }

  /** Safely split an oversized single line into <= maxBytes UTF-8 slices */
  _splitOversizedLine(line, maxBytes) {
    const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 1;
    const parts = [];
    let buf = Buffer.from(line, "utf8");
    while (buf.length > limit) {
      let cut = limit;
      // Back up if we landed on a UTF-8 continuation byte (10xxxxxx)
      while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
        cut -= 1;
      }
      if (cut === 0) cut = Math.min(buf.length, limit);
      parts.push(buf.subarray(0, cut).toString("utf8"));
      buf = buf.subarray(cut);
    }
    if (buf.length > 0) parts.push(buf.toString("utf8"));
    return parts;
  }

  /** Detect whether text/label should use heading-aware Markdown chunking */
  _isMarkdownContent(text, label = "") {
    if (/\.(?:md|mdx|markdown|mdown|mkd)$/i.test(String(label || "").trim())) {
      return true;
    }
    if (!text || typeof text !== "string") return false;
    const matches = text.match(/^#{1,6}\s+\S/gm);
    return Boolean(matches && matches.length >= 2);
  }

  /**
   * Heading-aware Markdown chunker (inspired by tobi/qmd MIT patterns):
   * preserves fenced code blocks, tracks heading breadcrumb stacks, and
   * breaks cleanly at heading/paragraph boundaries before byte budget limits.
   */
  chunkContentDetailed(text, maxBytes = MAX_CHUNK_BYTES, { label = "", isMarkdown = null } = {}) {
    if (!text) return [];
    const normalized = String(text).replace(/\r\n/g, "\n");
    const useMarkdown = isMarkdown !== null ? Boolean(isMarkdown) : this._isMarkdownContent(normalized, label);
    const lines = normalized.split("\n");

    if (!useMarkdown) {
      const results = [];
      let currentLines = [];
      let currentBytes = 0;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;

        if (lineBytes > maxBytes) {
          if (currentLines.length > 0) {
            results.push({ body: currentLines.join("\n"), title: label || "untitled" });
            currentLines = [];
            currentBytes = 0;
          }
          for (const slice of this._splitOversizedLine(line, maxBytes)) {
            results.push({ body: slice, title: label || "untitled" });
          }
          continue;
        }

        if (currentBytes + lineBytes > maxBytes && currentLines.length > 0) {
          results.push({ body: currentLines.join("\n"), title: label || "untitled" });
          currentLines = [line];
          currentBytes = lineBytes;
        } else {
          currentLines.push(line);
          currentBytes += lineBytes;
        }
      }
      if (currentLines.length > 0) {
        results.push({ body: currentLines.join("\n"), title: label || "untitled" });
      }
      return results;
    }

    // Markdown heading-aware + fenced-code-aware chunking
    const chunks = [];
    const headingStack = []; // [{ level, text }]
    let currentLines = [];
    let currentLineInFence = [];
    let currentBytes = 0;
    let currentHeadingPath = "";
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;

    const formatTitle = (hPath) => {
      if (label && hPath) return `${label} :: ${hPath}`;
      return hPath || label || "untitled";
    };

    const flush = () => {
      if (currentLines.length === 0) return;
      const body = currentLines.join("\n").trimEnd();
      if (body.length > 0) {
        chunks.push({ body, title: formatTitle(currentHeadingPath) });
      }
      currentLines = [];
      currentLineInFence = [];
      currentBytes = 0;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceMatch = line.length <= 1024 ? /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line) : null;
      if (fenceMatch) {
        const marker = fenceMatch[2];
        const rest = fenceMatch[3] || "";
        if (!inFence) {
          // CommonMark: backtick fence info string cannot contain backticks (prevents ```inline``` poisoning)
          if (marker[0] === "~" || !rest.includes("`")) {
            inFence = true;
            fenceChar = marker[0];
            fenceLen = marker.length;
          }
        } else if (marker[0] === fenceChar && marker.length >= fenceLen && rest.trim() === "") {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
        }
      }

      if (!inFence) {
        const headingMatch = parseMarkdownHeadingLinear(line);
        if (headingMatch) {
          const level = headingMatch.level;
          const headingText = headingMatch.text;
          const prevLevel = headingStack.length > 0 ? headingStack[headingStack.length - 1].level : 0;
          const isSiblingOrAscent = prevLevel > 0 && level <= prevLevel;

          // Flush before sibling/higher-level headings (preserves distinct section titles even for short sections),
          // or before child headings once current intro chunk has meaningful content.
          if (
            currentLines.length > 0 &&
            (isSiblingOrAscent || currentBytes >= Math.min(512, Math.floor(maxBytes * 0.2)))
          ) {
            flush();
          }

          while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
            headingStack.pop();
          }
          headingStack.push({ level, text: headingText });
          currentHeadingPath = headingStack.map((h) => h.text).join(" > ");
        }
      }

      const lineBytes = Buffer.byteLength(line, "utf8") + 1;

      if (lineBytes > maxBytes) {
        flush();
        for (const slice of this._splitOversizedLine(line, maxBytes)) {
          chunks.push({ body: slice, title: formatTitle(currentHeadingPath) });
        }
        continue;
      }

      if (currentBytes + lineBytes > maxBytes && currentLines.length > 0) {
        // Try to break on a blank line strictly OUTSIDE any fenced code block
        let splitIdx = -1;
        if (!inFence) {
          for (let k = currentLines.length - 1; k >= Math.floor(currentLines.length * 0.5); k--) {
            if (!currentLineInFence[k] && currentLines[k].trim() === "") {
              splitIdx = k;
              break;
            }
          }
        }
        if (splitIdx > 0) {
          const headPart = currentLines.slice(0, splitIdx);
          const tailPart = currentLines.slice(splitIdx + 1);
          const tailFence = currentLineInFence.slice(splitIdx + 1);
          const body = headPart.join("\n").trimEnd();
          if (body.length > 0) {
            chunks.push({ body, title: formatTitle(currentHeadingPath) });
          }
          const tailPlusLine = [...tailPart, line];
          const tailPlusBytes = Buffer.byteLength(tailPlusLine.join("\n"), "utf8") + 1;
          if (tailPlusBytes <= maxBytes) {
            currentLines = tailPlusLine;
            currentLineInFence = [...tailFence, inFence];
            currentBytes = tailPlusBytes;
          } else {
            const tailBody = tailPart.join("\n").trimEnd();
            if (tailBody.length > 0) {
              chunks.push({ body: tailBody, title: formatTitle(currentHeadingPath) });
            }
            currentHeadingPath = headingStack.map((h) => h.text).join(" > ");
            currentLines = [line];
            currentLineInFence = [inFence];
            currentBytes = lineBytes;
          }
        } else {
          flush();
          currentHeadingPath = headingStack.map((h) => h.text).join(" > ");
          currentLines = [line];
          currentLineInFence = [inFence];
          currentBytes = lineBytes;
        }
      } else {
        if (currentLines.length === 0) {
          currentHeadingPath = headingStack.map((h) => h.text).join(" > ");
        }
        currentLines.push(line);
        currentLineInFence.push(inFence);
        currentBytes += lineBytes;
      }
    }

    flush();
    return chunks;
  }

  /** Split content into chunks by byte budget (heading-aware for Markdown) */
  chunkContent(text, maxBytes = MAX_CHUNK_BYTES, options = {}) {
    return this.chunkContentDetailed(text, maxBytes, options).map((c) => c.body);
  }

  /** Index a text, file output, or tool response into SQLite FTS5 */
  indexContent({ sessionId, worktree, agent, kind, label, content, sourceId, isMarkdown = null, dedup = false }) {
    this.open();
    const sid = sessionId || "default";
    const wt = typeof worktree === "string" && worktree.trim() ? worktree.trim() : process.cwd();
    const normWt = normalizeWorktreePathForMatch(wt);
    const ag = agent || "antigravity";
    const k = kind || "content";
    const lbl = label || "untitled";
    const rawText = typeof content === "string" ? content : String(content || "");
    const totalBytes = Buffer.byteLength(rawText, "utf8");
    const contentHash = createHash("sha256").update(rawText, "utf8").digest("hex");
    const now = Date.now();

    if (dedup === true && !sourceId && totalBytes > 0) {
      const wtMatch = worktreeMatchExpr("worktree");
      const existing = this.db
        .prepare(`
          SELECT id, label, bytes_total, chunk_count
          FROM sources
          WHERE session_id = ? AND ${wtMatch} AND content_hash = ?
          ORDER BY accessed_ts DESC
          LIMIT 1
        `)
        .get(sid, normWt, contentHash);
      if (existing) {
        this._withBusyRetry(() => {
          this.db.prepare("UPDATE sources SET accessed_ts = ? WHERE id = ?").run(now, existing.id);
        });
        return {
          sourceId: existing.id,
          bytesTotal: existing.bytes_total,
          chunkCount: existing.chunk_count,
          label: existing.label,
          contentHash,
          deduplicated: true
        };
      }
    }

    const id =
      sourceId ||
      `s_${now}_${process.pid.toString(36)}_${randomBytes(3).toString("hex")}_${(++this.sourceCounter).toString(36)}`;
    const isoDate = new Date(now).toISOString();

    const detailedChunks = this.chunkContentDetailed(rawText, MAX_CHUNK_BYTES, { label: lbl, isMarkdown });
    const chunkCount = detailedChunks.length;

    const deleteOldChunks = this.db.prepare("DELETE FROM chunks WHERE source_id = ?");
    const deleteOldChunksTri = this.db.prepare("DELETE FROM chunks_tri WHERE source_id = ?");
    const insertSource = this.db.prepare(`
      INSERT OR REPLACE INTO sources (
        id, session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts, content_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertChunk = this.db.prepare(`
      INSERT INTO chunks (source_id, session_id, worktree, agent, ord, body, title)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const insertChunkTri = this.db.prepare(`
      INSERT INTO chunks_tri (source_id, session_id, ord, body)
      VALUES (?, ?, ?, ?)
    `);

    this._withWriteTx(() => {
      deleteOldChunks.run(id);
      deleteOldChunksTri.run(id);
      insertSource.run(id, sid, wt, ag, k, lbl, totalBytes, chunkCount, now, isoDate, now, contentHash);

      for (let ord = 0; ord < chunkCount; ord++) {
        const ch = detailedChunks[ord];
        insertChunk.run(id, sid, wt, ag, ord, ch.body, ch.title || lbl);
        insertChunkTri.run(id, sid, ord, ch.body);
      }
    });

    this.pruneStaleSources();

    return {
      sourceId: id,
      bytesTotal: totalBytes,
      chunkCount,
      label: lbl,
      contentHash,
      deduplicated: false,
      chunks: detailedChunks.map((c) => c.body),
      chunkTitles: detailedChunks.map((c) => c.title)
    };
  }

  /**
   * Index multiple files/documents into a single unified collection source.
   * Preserves per-file relative paths & Markdown heading breadcrumbs while avoiding
   * per-session source LRU cap exhaustion.
   */
  indexDocuments({
    sessionId,
    worktree,
    agent,
    kind = "directory",
    label,
    documents = [],
    sourceId,
    dedup = false
  }) {
    this.open();
    const sid = sessionId || "default";
    const wt = typeof worktree === "string" && worktree.trim() ? worktree.trim() : process.cwd();
    const normWt = normalizeWorktreePathForMatch(wt);
    const ag = agent || "antigravity";
    const k = kind || "directory";
    const lbl = label || "collection";
    const docList = Array.isArray(documents)
      ? documents
          .filter((d) => d && typeof d === "object")
          .map((d) => ({
            relPath: String(d.relPath || d.label || "untitled"),
            content: typeof d.content === "string" ? d.content : String(d.content || ""),
            isMarkdown: d.isMarkdown ?? null
          }))
          .filter((d) => d.content.length > 0)
      : [];
    docList.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

    const hasher = createHash("sha256");
    let totalBytes = 0;
    for (const doc of docList) {
      totalBytes += Buffer.byteLength(doc.content, "utf8");
      hasher.update(doc.relPath, "utf8");
      hasher.update("\0", "utf8");
      hasher.update(doc.content, "utf8");
      hasher.update("\0", "utf8");
    }
    const contentHash = hasher.digest("hex");
    const now = Date.now();

    if (dedup === true && !sourceId && totalBytes > 0) {
      const wtMatch = worktreeMatchExpr("worktree");
      const existing = this.db
        .prepare(`
          SELECT id, label, bytes_total, chunk_count
          FROM sources
          WHERE session_id = ? AND ${wtMatch} AND content_hash = ?
          ORDER BY accessed_ts DESC
          LIMIT 1
        `)
        .get(sid, normWt, contentHash);
      if (existing) {
        this._withBusyRetry(() => {
          this.db.prepare("UPDATE sources SET accessed_ts = ? WHERE id = ?").run(now, existing.id);
        });
        return {
          sourceId: existing.id,
          bytesTotal: existing.bytes_total,
          chunkCount: existing.chunk_count,
          fileCount: docList.length,
          label: existing.label,
          contentHash,
          deduplicated: true
        };
      }
    }

    const id =
      sourceId ||
      `s_${now}_${process.pid.toString(36)}_${randomBytes(3).toString("hex")}_${(++this.sourceCounter).toString(36)}`;
    const isoDate = new Date(now).toISOString();

    const detailedChunks = [];
    for (const doc of docList) {
      const chunksForDoc = this.chunkContentDetailed(doc.content, MAX_CHUNK_BYTES, {
        label: doc.relPath,
        isMarkdown: doc.isMarkdown
      });
      for (const ch of chunksForDoc) {
        detailedChunks.push(ch);
      }
    }
    const chunkCount = detailedChunks.length;

    const deleteOldChunks = this.db.prepare("DELETE FROM chunks WHERE source_id = ?");
    const deleteOldChunksTri = this.db.prepare("DELETE FROM chunks_tri WHERE source_id = ?");
    const insertSource = this.db.prepare(`
      INSERT OR REPLACE INTO sources (
        id, session_id, worktree, agent, kind, label, bytes_total, chunk_count, created_ts, created_at, accessed_ts, content_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertChunk = this.db.prepare(`
      INSERT INTO chunks (source_id, session_id, worktree, agent, ord, body, title)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const insertChunkTri = this.db.prepare(`
      INSERT INTO chunks_tri (source_id, session_id, ord, body)
      VALUES (?, ?, ?, ?)
    `);

    this._withWriteTx(() => {
      deleteOldChunks.run(id);
      deleteOldChunksTri.run(id);
      insertSource.run(id, sid, wt, ag, k, lbl, totalBytes, chunkCount, now, isoDate, now, contentHash);
      for (let ord = 0; ord < chunkCount; ord++) {
        const ch = detailedChunks[ord];
        insertChunk.run(id, sid, wt, ag, ord, ch.body, ch.title || lbl);
        insertChunkTri.run(id, sid, ord, ch.body);
      }
    });

    this.pruneStaleSources();

    return {
      sourceId: id,
      bytesTotal: totalBytes,
      chunkCount,
      fileCount: docList.length,
      label: lbl,
      contentHash,
      deduplicated: false
    };
  }

  /** Search indexed chunks using BM25 + Trigram Reciprocal Rank Fusion */
  search({
    queries,
    sourceId,
    sessionId,
    worktree,
    scope = "session",
    limit = 5,
    offset = 0,
    includeMemory = true,
    sinceTs = null
  }) {
    this.open();
    const queryList = Array.isArray(queries) ? queries : [queries];
    const maxHits = Math.min(Math.max(1, Math.trunc(Number(limit)) || 5), 20);
    const skipHits = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(Number(offset)) || 0));
    const parsedSinceTs =
      sinceTs !== null && sinceTs !== undefined && sinceTs !== "" && typeof sinceTs !== "boolean"
        ? Number(sinceTs)
        : NaN;
    const effSinceTs = Number.isFinite(parsedSinceTs) && parsedSinceTs > 0 ? parsedSinceTs : null;
    const effScope = scope === "all" ? "all" : scope === "worktree" ? "worktree" : "session";
    const effSid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "default";
    const effWorktree = typeof worktree === "string" && worktree.trim() ? worktree.trim() : "";
    const effWorktreeNorm = effWorktree ? normalizeWorktreePathForMatch(effWorktree) : "";
    const wtMatchSources = worktreeMatchExpr("s.worktree");
    const isAnonSid = effSid === "default" || effSid.startsWith("workspace:");
    const rootSid =
      effScope === "session" && !isAnonSid && typeof this.resolveRootSessionId === "function"
        ? this.resolveRootSessionId(effSid)
        : effSid;
    const familyIds =
      effScope === "session" && !isAnonSid && typeof this.getSessionFamilyIds === "function"
        ? this.getSessionFamilyIds(rootSid)
        : [rootSid];
    const allowMemory = includeMemory !== false;
    const isMemSource = typeof sourceId === "string" && sourceId.startsWith("mem:");
    const memorySessionIds =
      allowMemory && (!sourceId || isMemSource) && effWorktree
        ? computeWorkspaceMemorySessionIds(effWorktree)
        : [];
    const effectiveFamilyIds =
      effScope === "session" && !isAnonSid && memorySessionIds.length > 0
        ? Array.from(new Set([...familyIds, ...memorySessionIds]))
        : familyIds;

    // Rank every matching chunk before paging. Keep the large intermediate result
    // in SQLite, and fetch bodies only for the small page returned to the caller.
    const rankedStreams = [];
    const bindings = [];
    for (const [table, sanitize] of [["chunks", sanitizeFtsQuery], ["chunks_tri", sanitizeTrigramQuery]]) {
      const terms = queryList.map(sanitize).filter(Boolean);
      if (terms.length === 0) continue;
      const isPorter = table === "chunks";
      const conditions = [`${table} MATCH q.value`];
      bindings.push(JSON.stringify(terms));
      if (!allowMemory) conditions.push("c.session_id NOT LIKE 'memory:%'");
      if (sourceId) {
        conditions.push("c.source_id = ?");
        bindings.push(sourceId);
      }
      if (effSinceTs !== null) {
        conditions.push("s.created_ts >= ?");
        bindings.push(effSinceTs);
      }

      let joinSources = effSinceTs !== null;
      const sessionCondition = (ids) => {
        bindings.push(...ids);
        return `c.session_id IN (${ids.map(() => "?").join(",")})`;
      };
      if (effScope === "session") {
        if (isAnonSid) {
          joinSources = true;
          const sessionMatch = sessionCondition([effSid, ...memorySessionIds]);
          conditions.push(`(${sessionMatch} OR (s.origin_session_id = ? AND (? = '' OR ${wtMatchSources})))`);
          bindings.push(effSid, effWorktreeNorm, effWorktreeNorm);
        } else {
          conditions.push(sessionCondition(effectiveFamilyIds));
        }
      } else if (effScope === "worktree") {
        if (effWorktreeNorm) {
          if (!isPorter) joinSources = true;
          const matchWorkspace = isPorter ? worktreeMatchExpr("c.worktree") : wtMatchSources;
          bindings.push(effWorktreeNorm);
          conditions.push(memorySessionIds.length
            ? `(${matchWorkspace} OR ${sessionCondition(memorySessionIds)})`
            : matchWorkspace);
        } else {
          conditions.push(sessionCondition([effSid]));
        }
      }
      rankedStreams.push(`
        SELECT c.source_id, c.ord, ${isPorter ? "c.rowid" : "NULL"} AS porter_id,
               ${isPorter ? "NULL" : "c.rowid"} AS tri_id,
               row_number() OVER (PARTITION BY q.key ORDER BY c.rank, c.source_id, c.ord) AS position
        FROM json_each(?) q CROSS JOIN ${table} c
        ${joinSources ? "LEFT JOIN sources s ON s.id = c.source_id" : ""}
        WHERE ${conditions.join(" AND ")}
      `);
    }

    // Short 2-char CJK/Kana/Hangul fallback stream (skipped completely when no 2-char CJK token is queried;
    // deduplicated and capped at 20 queries to stay far below SQLite's 500 compound-SELECT limit)
    const seenShortCjkKeys = new Set();
    const shortCjkQueries = [];
    for (const q of queryList) {
      const terms = extractShortCjkQueryTerms(q);
      if (terms.length === 0) continue;
      const key = terms.join("\0");
      if (seenShortCjkKeys.has(key)) continue;
      seenShortCjkKeys.add(key);
      shortCjkQueries.push(terms);
      if (shortCjkQueries.length >= 20) break;
    }
    for (const cjkTerms of shortCjkQueries) {
      const streamConditions = [];
      const streamBindings = [];
      const primaryTerm =
        cjkTerms.find((t) => /^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]{2}$/.test(t)) ||
        cjkTerms[0];

      // ORDER BY bindings appear before WHERE bindings in SQL text
      streamBindings.push(primaryTerm, primaryTerm);

      if (!allowMemory) streamConditions.push("c.session_id NOT LIKE 'memory:%'");
      if (sourceId) {
        streamConditions.push("c.source_id = ?");
        streamBindings.push(sourceId);
      }
      if (effSinceTs !== null) {
        streamConditions.push("s.created_ts >= ?");
        streamBindings.push(effSinceTs);
      }

      let joinSources = effSinceTs !== null;
      const pushSessionCond = (ids) => {
        streamBindings.push(...ids);
        return `c.session_id IN (${ids.map(() => "?").join(",")})`;
      };
      if (effScope === "session") {
        if (isAnonSid) {
          joinSources = true;
          const sessionMatch = pushSessionCond([effSid, ...memorySessionIds]);
          streamConditions.push(
            `(${sessionMatch} OR (s.origin_session_id = ? AND (? = '' OR ${wtMatchSources})))`
          );
          streamBindings.push(effSid, effWorktreeNorm, effWorktreeNorm);
        } else {
          streamConditions.push(pushSessionCond(effectiveFamilyIds));
        }
      } else if (effScope === "worktree") {
        if (effWorktreeNorm) {
          const matchWorkspace = worktreeMatchExpr("c.worktree");
          streamBindings.push(effWorktreeNorm);
          streamConditions.push(
            memorySessionIds.length
              ? `(${matchWorkspace} OR ${pushSessionCond(memorySessionIds)})`
              : matchWorkspace
          );
        } else {
          streamConditions.push(pushSessionCond([effSid]));
        }
      }

      for (const term of cjkTerms) {
        streamConditions.push(
          "(instr(lower(coalesce(c.body, '')), ?) > 0 OR instr(lower(coalesce(c.title, '')), ?) > 0)"
        );
        streamBindings.push(term, term);
      }

      bindings.push(...streamBindings);
      rankedStreams.push(`
        SELECT c.source_id, c.ord, c.rowid AS porter_id, NULL AS tri_id,
               row_number() OVER (
                 ORDER BY
                   CASE WHEN instr(lower(coalesce(c.title, '')), ?) > 0 THEN 0 ELSE 1 END ASC,
                   (length(lower(coalesce(c.body, ''))) - length(replace(lower(coalesce(c.body, '')), ?, ''))) DESC,
                   c.source_id ASC,
                   c.ord ASC
               ) AS position
        FROM chunks c
        ${joinSources ? "LEFT JOIN sources s ON s.id = c.source_id" : ""}
        WHERE ${streamConditions.join(" AND ")}
      `);
    }

    if (rankedStreams.length === 0) {
      return { hits: [], totalMatches: 0, returned: 0, offset: skipHits, limit: maxHits };
    }
    const orderBy = "rrfScore DESC, sourceId, ord";
    const pageRows = this.db.prepare(`
      WITH ranked AS (${rankedStreams.join(" UNION ALL ")}),
      fused AS MATERIALIZED (
        SELECT source_id AS sourceId, ord, max(porter_id) AS porterRowid, max(tri_id) AS triRowid,
               sum(1.0 / (? + position)) AS rrfScore, count(*) AS matches
        FROM ranked GROUP BY source_id, ord
      ),
      page AS (SELECT * FROM fused ORDER BY ${orderBy} LIMIT ? OFFSET ?)
      SELECT totals.totalMatches, page.*
      FROM (SELECT count(*) AS totalMatches FROM fused) totals LEFT JOIN page ON 1
      ORDER BY ${orderBy}
    `).all(...bindings, RRF_K, maxHits, skipHits);
    // LEFT JOIN keeps the total even for an empty or out-of-range page.
    const totalMatches = pageRows[0].totalMatches;
    const paginated = pageRows.filter((row) => row.sourceId !== null);

    const lookupChunkByRowidStmt = this.db.prepare("SELECT body, title FROM chunks WHERE rowid = ? LIMIT 1");
    const lookupTriByRowidStmt = this.db.prepare("SELECT body FROM chunks_tri WHERE rowid = ? LIMIT 1");
    const lookupTitleStmt = this.db.prepare("SELECT title FROM chunks WHERE source_id = ? AND ord = ? LIMIT 1");
    const touchSourceStmt = this.db.prepare("UPDATE sources SET accessed_ts = ? WHERE id = ?");
    const nowTs = Date.now();
    const touchedSources = new Set();

    const truncatedHits = [];
    const formatted = paginated.map((hit) => {
      if (hit.porterRowid !== null) {
        try {
          const row = lookupChunkByRowidStmt.get(hit.porterRowid);
          if (row) {
            hit.body = row.body || "";
            if (row.title) hit.title = row.title;
          }
        } catch {}
      }
      if (!hit.body && hit.triRowid !== null) {
        try {
          const row = lookupTriByRowidStmt.get(hit.triRowid);
          if (row && row.body) hit.body = row.body;
        } catch {}
      }
      if (!hit.title) {
        try {
          const row = lookupTitleStmt.get(hit.sourceId, hit.ord);
          if (row && row.title) hit.title = row.title;
        } catch {}
      }
      if (hit.sourceId && !touchedSources.has(hit.sourceId)) {
        touchedSources.add(hit.sourceId);
        try { touchSourceStmt.run(nowTs, hit.sourceId); } catch {}
      }
      const { snippet, truncated } = extractMatchCenteredSnippetWithMeta(hit.body || "", queryList, SNIPPET_MAX_BYTES);
      truncatedHits.push(Boolean(truncated));
      return {
        sourceId: hit.sourceId,
        ord: hit.ord,
        title: hit.title || hit.sourceId,
        rrfScore: parseFloat(hit.rrfScore.toFixed(5)),
        matches: hit.matches,
        snippet
      };
    });

    return {
      hits: formatted,
      totalMatches,
      returned: formatted.length,
      offset: skipHits,
      limit: maxHits,
      hasTruncatedSnippets: truncatedHits.some(Boolean),
      truncatedHits
    };
  }

  /** Record an event in the session journal */
  recordEvent({
    sessionId,
    worktree,
    agent,
    kind,
    tool,
    key,
    path: filePath,
    ok = 1,
    exitCode,
    bytes = 0,
    body = "",
    turn = 0,
    sandboxBytes = 0,
    returnedBytes = 0,
    executionReceipt = null,
    sourceId = null,
    claimFingerprint = null,
    claimedConv = null
  }) {
    this.open();
    const now = new Date().toISOString();
    const insert = this.db.prepare(`
      INSERT INTO events (
        session_id, worktree, agent, kind, tool, key, path, ok, exit_code, bytes, body, turn, sandbox_bytes, returned_bytes, execution_receipt, source_id, claim_fingerprint, claimed_conv, created_at, accessed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = this._withBusyRetry(() =>
      insert.run(
        sessionId || "default",
        worktree || process.cwd(),
        agent || "antigravity",
        kind || "tool",
        tool || null,
        key || null,
        filePath || null,
        ok ? 1 : 0,
        exitCode ?? (ok ? 0 : 1),
        bytes,
        body || null,
        turn,
        sandboxBytes,
        returnedBytes,
        executionReceipt,
        sourceId || null,
        claimFingerprint || null,
        claimedConv || null,
        now,
        now
      )
    );

    return { seq: result.lastInsertRowid };
  }

  _resolveValidClaimOwner(sessionId) {
    const raw = typeof sessionId === "string" ? sessionId.trim() : "";
    if (
      !raw ||
      raw.length > 128 ||
      /[\x00-\x1f\x7f\\/]/.test(raw) ||
      /^(?:default|all|app|lifetime|__unbound__)$/i.test(raw) ||
      /^workspace:/i.test(raw)
    ) {
      return "";
    }
    this.open();
    const resolved = typeof this.resolveRootSessionId === "function" ? this.resolveRootSessionId(raw) : raw;
    if (
      resolved &&
      resolved.length <= 128 &&
      !/[\x00-\x1f\x7f\\/]/.test(resolved) &&
      !/^(?:default|all|app|lifetime|__unbound__)$/i.test(resolved) &&
      !/^workspace:/i.test(resolved)
    ) {
      return resolved;
    }
    return raw;
  }

  claimExecutionReceipts(sessionId, receipts) {
    if (!Array.isArray(receipts) || !receipts.length) return;
    const owner = this._resolveValidClaimOwner(sessionId);
    if (!owner) return;

    const findPending = this.db.prepare(
      "SELECT seq, source_id FROM events WHERE execution_receipt = ? " +
      "AND (session_id = 'default' OR session_id GLOB 'workspace:*') " +
      "AND ((tool = 'ctx_execute' AND kind = 'execution') OR (tool = 'ctx_index' AND kind = 'index') OR (tool = 'ctx_batch' AND kind = 'batch'))"
    );
    const claimEvent = this.db.prepare(
      "UPDATE events SET session_id = ?, execution_receipt = NULL WHERE seq = ? AND execution_receipt = ?"
    );
    const claimSource = this.db.prepare(
      "UPDATE sources SET session_id = ?, origin_session_id = COALESCE(origin_session_id, session_id) " +
      "WHERE id = ? AND (session_id = 'default' OR session_id GLOB 'workspace:*')"
    );
    const claimChunks = this.db.prepare(
      "UPDATE chunks SET session_id = ? WHERE source_id = ? AND (session_id = 'default' OR session_id GLOB 'workspace:*')"
    );
    const claimChunksTri = this.db.prepare(
      "UPDATE chunks_tri SET session_id = ? WHERE source_id = ? AND (session_id = 'default' OR session_id GLOB 'workspace:*')"
    );

    for (const receipt of receipts) {
      if (typeof receipt !== "string" || !receipt) continue;
      const row = findPending.get(receipt);
      if (!row) continue;
      this._withWriteTx(() => {
        const res = claimEvent.run(owner, row.seq, receipt);
        if (res.changes > 0 && row.source_id) {
          claimSource.run(owner, row.source_id);
          claimChunks.run(owner, row.source_id);
          claimChunksTri.run(owner, row.source_id);
        }
      });
    }
  }

  claimFastToolEvent(sessionId, { fingerprint = "", tool = "", worktree = "", directConvId = "" } = {}) {
    if (typeof fingerprint !== "string" || !fingerprint) return 0;
    const owner = this._resolveValidClaimOwner(sessionId);
    if (!owner) return 0;
    const rawDirect = typeof directConvId === "string" ? directConvId.trim() : "";
    const claimantConv =
      rawDirect && rawDirect.length <= 128 && !/[\x00-\x1f\x7f\\/]/.test(rawDirect) && !/^(?:default|all|app|lifetime|__unbound__)$/i.test(rawDirect)
        ? rawDirect
        : owner;
    const normWt = normalizeWorktreePathForMatch(worktree);
    const wtMatch = worktreeMatchExpr("worktree");
    const toolFilter = typeof tool === "string" && ["read_slices", "run_checks", "batch_search"].includes(tool) ? tool : "";

    let candidate;
    if (toolFilter) {
      candidate = this.db
        .prepare(
          "SELECT seq FROM events WHERE claim_fingerprint = ? AND tool = ? " +
          "AND (session_id = 'default' OR session_id GLOB 'workspace:*') " +
          `ORDER BY CASE WHEN ? != '' AND ${wtMatch} THEN 0 ELSE 1 END ASC, seq DESC LIMIT 1`
        )
        .get(fingerprint, toolFilter, normWt, normWt);
    } else {
      candidate = this.db
        .prepare(
          "SELECT seq FROM events WHERE claim_fingerprint = ? AND tool IN ('read_slices', 'run_checks', 'batch_search') " +
          "AND (session_id = 'default' OR session_id GLOB 'workspace:*') " +
          `ORDER BY CASE WHEN ? != '' AND ${wtMatch} THEN 0 ELSE 1 END ASC, seq DESC LIMIT 1`
        )
        .get(fingerprint, normWt, normWt);
    }
    if (!candidate) return 0;
    let claimed = 0;
    this._withWriteTx(() => {
      const res = this.db
        .prepare(
          "UPDATE events SET session_id = ?, claimed_conv = ? WHERE seq = ? AND (session_id = 'default' OR session_id GLOB 'workspace:*')"
        )
        .run(owner, claimantConv, candidate.seq);
      claimed = res.changes || 0;
    });
    return claimed;
  }

  claimFastToolClaims(sessionId, claims, { directConvId = "", windowStartIso = "", isFullTranscript = null } = {}) {
    if (!Array.isArray(claims) || !claims.length) return 0;
    const owner = this._resolveValidClaimOwner(sessionId);
    if (!owner) return 0;
    const rawDirect = typeof directConvId === "string" ? directConvId.trim() : "";
    const claimantConv =
      rawDirect && rawDirect.length <= 128 && !/[\x00-\x1f\x7f\\/]/.test(rawDirect) && !/^(?:default|all|app|lifetime|__unbound__)$/i.test(rawDirect)
        ? rawDirect
        : owner;
    const safeWindowIso = typeof windowStartIso === "string" ? windowStartIso.trim() : "";
    const fullMode = typeof isFullTranscript === "boolean" ? isFullTranscript : !safeWindowIso;

    const byFp = new Map();
    for (const item of claims) {
      if (!item || typeof item.fingerprint !== "string" || !item.fingerprint) continue;
      const list = byFp.get(item.fingerprint) || [];
      list.push(item);
      byFp.set(item.fingerprint, list);
    }
    if (byFp.size === 0) return 0;

    const listOwnedStmt =
      claimantConv === owner
        ? this.db.prepare(
            "SELECT seq, created_at FROM events WHERE claim_fingerprint = ? " +
            "AND (claimed_conv = ? OR (claimed_conv IS NULL AND session_id = ?)) " +
            "ORDER BY seq ASC"
          )
        : this.db.prepare(
            "SELECT seq, created_at FROM events WHERE claim_fingerprint = ? " +
            "AND claimed_conv = ? ORDER BY seq ASC"
          );
    const listPendingStmt = this.db.prepare(
      "SELECT seq, tool, created_at FROM events WHERE claim_fingerprint = ? " +
      "AND tool IN ('read_slices', 'run_checks', 'batch_search') " +
      "AND (session_id = 'default' OR session_id GLOB 'workspace:*') " +
      "ORDER BY seq ASC"
    );
    const updateSeqStmt = this.db.prepare(
      "UPDATE events SET session_id = ?, claimed_conv = ? WHERE seq = ? AND (session_id = 'default' OR session_id GLOB 'workspace:*')"
    );

    const pickClosestRow = (rows, anchorMs, winLo = -Infinity, winHi = Infinity) => {
      let pickIdx = -1;
      let bestDiff = Infinity;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.used) continue;
        if (winLo > -Infinity || winHi < Infinity) {
          if (!Number.isFinite(r.ts) || r.ts < winLo || r.ts > winHi) continue;
        }
        if (Number.isFinite(anchorMs) && Number.isFinite(r.ts)) {
          const diff = Math.abs(r.ts - anchorMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            pickIdx = i;
          }
        } else if (pickIdx === -1) {
          pickIdx = i;
        }
      }
      return pickIdx;
    };

    let totalClaimed = 0;
    for (const [fp, entries] of byFp.entries()) {
      const pendingRows = listPendingStmt.all(fp).map((r) => ({
        seq: r.seq,
        ts: Date.parse(r.created_at),
        created_at: r.created_at,
        used: false
      }));
      if (!pendingRows.length) continue;

      const ownedRaw =
        claimantConv === owner
          ? listOwnedStmt.all(fp, claimantConv, owner)
          : listOwnedStmt.all(fp, claimantConv);
      const ownedRows = ownedRaw.map((r) => ({
        seq: r.seq,
        ts: Date.parse(r.created_at),
        created_at: r.created_at,
        used: false
      }));

      const selectedSeqs = [];
      if (fullMode) {
        const needed = entries.length - ownedRows.length;
        if (needed <= 0) continue;

        const unmatched = entries.map((entry) => ({
          entry,
          anchor: Number.isFinite(entry.completedAtMs)
            ? entry.completedAtMs
            : Number.isFinite(entry.createdAtMs)
              ? entry.createdAtMs
              : NaN
        }));
        for (const owned of ownedRows) {
          if (unmatched.length === 0) break;
          let matchIdx = 0;
          if (Number.isFinite(owned.ts)) {
            let bestDiff = Infinity;
            for (let i = 0; i < unmatched.length; i++) {
              const diff = Number.isFinite(unmatched[i].anchor)
                ? Math.abs(unmatched[i].anchor - owned.ts)
                : Infinity;
              if (diff < bestDiff) {
                bestDiff = diff;
                matchIdx = i;
              }
            }
          }
          unmatched.splice(matchIdx, 1);
        }

        for (const item of unmatched) {
          const pickIdx = pickClosestRow(pendingRows, item.anchor);
          if (pickIdx === -1) break;
          pendingRows[pickIdx].used = true;
          selectedSeqs.push(pendingRows[pickIdx].seq);
        }
      } else {
        const timed = [];
        const untimed = [];
        for (const entry of entries) {
          if (Number.isFinite(entry.createdAtMs) || Number.isFinite(entry.completedAtMs)) {
            timed.push(entry);
          } else {
            untimed.push(entry);
          }
        }
        for (const entry of timed) {
          const hasStart = Number.isFinite(entry.createdAtMs);
          const hasEnd = Number.isFinite(entry.completedAtMs);
          const anchor = hasEnd ? entry.completedAtMs : entry.createdAtMs;
          const winLo = hasStart && hasEnd
            ? Math.min(entry.createdAtMs, entry.completedAtMs) - 5000
            : anchor - 15000;
          const winHi = hasStart && hasEnd
            ? Math.max(entry.createdAtMs, entry.completedAtMs) + 5000
            : anchor + 5000;

          const ownedIdx = pickClosestRow(ownedRows, anchor, winLo, winHi);
          if (ownedIdx !== -1) {
            ownedRows[ownedIdx].used = true;
            continue;
          }
          const pendIdx = pickClosestRow(pendingRows, anchor, winLo, winHi);
          if (pendIdx !== -1) {
            pendingRows[pendIdx].used = true;
            selectedSeqs.push(pendingRows[pendIdx].seq);
          }
        }
        if (untimed.length > 0) {
          const ownedInWin = ownedRows.filter(
            (r) => !r.used && (!safeWindowIso || r.created_at >= safeWindowIso)
          ).length;
          let neededUntimed = untimed.length - ownedInWin;
          if (neededUntimed > 0) {
            for (const r of pendingRows) {
              if (neededUntimed <= 0) break;
              if (r.used) continue;
              if (safeWindowIso && r.created_at < safeWindowIso) continue;
              r.used = true;
              selectedSeqs.push(r.seq);
              neededUntimed -= 1;
            }
          }
        }
      }

      if (selectedSeqs.length > 0) {
        this._withWriteTx(() => {
          for (const seq of selectedSeqs) {
            const res = updateSeqStmt.run(owner, claimantConv, seq);
            totalClaimed += res.changes || 0;
          }
        });
      }
    }
    return totalClaimed;
  }

  /** Retrieve compaction / state resume block */
  getResumeState(sessionId, limit = 5, options = {}) {
    this.open();
    const sid = sessionId || "default";
    const sinceTs = options.sinceTs || null;
    const sinceIso = sinceTs ? new Date(sinceTs).toISOString() : null;

    let sources;
    let events;

    if (sid === "all" || sid === "lifetime") {
      sources = this.db
        .prepare(`
          SELECT id, label, kind, bytes_total, chunk_count, created_at
          FROM sources
          ORDER BY created_ts DESC
          LIMIT ?
        `)
        .all(limit);
      events = this.db
        .prepare(`
          SELECT seq, tool, kind, key, path, ok, sandbox_bytes, returned_bytes, agent, created_at
          FROM events
          ORDER BY seq DESC
          LIMIT ?
        `)
        .all(limit);
    } else if (sid === "app" && sinceIso) {
      sources = this.db
        .prepare(`
          SELECT id, label, kind, bytes_total, chunk_count, created_at
          FROM sources
          WHERE created_at >= ? OR created_ts >= ?
          ORDER BY created_ts DESC
          LIMIT ?
        `)
        .all(sinceIso, sinceTs, limit);
      events = this.db
        .prepare(`
          SELECT seq, tool, kind, key, path, ok, sandbox_bytes, returned_bytes, agent, created_at
          FROM events
          WHERE created_at >= ?
          ORDER BY seq DESC
          LIMIT ?
        `)
        .all(sinceIso, limit);
    } else {
      const rootSid = typeof this.resolveRootSessionId === "function" ? this.resolveRootSessionId(sid) : sid;
      const familyIds = typeof this.getSessionFamilyIds === "function" ? this.getSessionFamilyIds(rootSid) : [rootSid];
      const inClause = familyIds.length > 1 ? `IN (${familyIds.map(() => "?").join(",")})` : "= ?";
      const sidParams = familyIds.length > 1 ? familyIds : [rootSid];
      sources = this.db
        .prepare(`
          SELECT id, label, kind, bytes_total, chunk_count, created_at
          FROM sources
          WHERE session_id ${inClause}
          ORDER BY created_ts DESC
          LIMIT ?
        `)
        .all(...sidParams, limit);
      events = this.db
        .prepare(`
          SELECT seq, tool, kind, key, path, ok, sandbox_bytes, returned_bytes, agent, created_at
          FROM events
          WHERE session_id ${inClause}
          ORDER BY seq DESC
          LIMIT ?
        `)
        .all(...sidParams, limit);
    }

    return {
      sessionId: sid,
      recentSources: sources,
      recentEvents: events,
      sessionCheckpoint: sinceTs ? this.getSessionCheckpoint(sid, { sinceTs }) : this.getSessionCheckpoint(sid)
    };
  }

  /** Retrieve full event body by sequence number (scoped to session when sessionId is provided) */
  getEventBySeq(seq, sessionId = null) {
    this.open();
    const numSeq = typeof seq === "object" && seq !== null ? Number(seq.seq) : Number(seq);
    if (!Number.isInteger(numSeq) || numSeq <= 0) return null;
    if (sessionId && sessionId !== "all" && sessionId !== "lifetime" && sessionId !== "app") {
      const rootSid = typeof this.resolveRootSessionId === "function" ? this.resolveRootSessionId(sessionId) : sessionId;
      const familyIds = typeof this.getSessionFamilyIds === "function" ? this.getSessionFamilyIds(rootSid) : [rootSid];
      const inClause = familyIds.length > 1 ? `IN (${familyIds.map(() => "?").join(",")})` : "= ?";
      const sidParams = familyIds.length > 1 ? familyIds : [rootSid];
      const row = this.db.prepare(`SELECT * FROM events WHERE seq = ? AND session_id ${inClause}`).get(numSeq, ...sidParams);
      return row || null;
    }
    if (sessionId === "app") {
      return null;
    }
    const row = this.db.prepare("SELECT * FROM events WHERE seq = ?").get(numSeq);
    return row || null;
  }

  /** Retrieve all chunks for a specific source */
  getSourceChunks(sourceId) {
    this.open();
    if (!sourceId) return [];
    return this.db
      .prepare("SELECT ord, body, title FROM chunks WHERE source_id = ? ORDER BY ord ASC")
      .all(sourceId);
  }

  /**
   * Retrieve a target chunk and optional neighboring chunks by `sourceId + ord`,
   * enforcing the same session / worktree / memory visibility boundary as `search()`.
   */
  getChunkWindow({
    sourceId,
    ord = 0,
    contextChunks = 0,
    sessionId = null,
    worktree = "",
    scope = "session",
    includeMemory = true
  } = {}) {
    this.open();
    const sidClean = typeof sourceId === "string" ? sourceId.trim() : "";
    if (!sidClean) return null;
    const rawOrd = Number(ord);
    if (!Number.isInteger(rawOrd) || rawOrd < 0) return null;
    const rawCtx = Number(contextChunks);
    const effCtx = Number.isFinite(rawCtx) ? Math.min(3, Math.max(0, Math.trunc(rawCtx))) : 0;

    const src = this.db
      .prepare(
        "SELECT id, session_id, origin_session_id, worktree, kind, label, bytes_total, chunk_count, created_at FROM sources WHERE id = ? LIMIT 1"
      )
      .get(sidClean);
    if (!src) return null;

    const allowMemory = includeMemory !== false;
    const srcSid = String(src.session_id || "");
    if (!allowMemory && srcSid.startsWith("memory:")) return null;

    const effScope = scope === "all" ? "all" : scope === "worktree" ? "worktree" : "session";
    const effSid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : "default";
    const effWorktree = typeof worktree === "string" && worktree.trim() ? worktree.trim() : "";
    const effWorktreeNorm = effWorktree ? normalizeWorktreePathForMatch(effWorktree) : "";
    const srcWorktreeNorm = normalizeWorktreePathForMatch(src.worktree || "");
    const memorySessionIds =
      allowMemory && effWorktree ? computeWorkspaceMemorySessionIds(effWorktree) : [];

    if (effScope === "worktree") {
      if (effWorktreeNorm) {
        const visible =
          srcWorktreeNorm === effWorktreeNorm || memorySessionIds.includes(srcSid);
        if (!visible) return null;
      } else if (srcSid !== effSid) {
        return null;
      }
    } else if (effScope === "session") {
      const isAnonSid = effSid === "default" || effSid.startsWith("workspace:");
      if (isAnonSid) {
        const directAllowed = [effSid, ...memorySessionIds].includes(srcSid);
        const originAllowed =
          src.origin_session_id === effSid &&
          (!effWorktreeNorm || srcWorktreeNorm === effWorktreeNorm);
        if (!directAllowed && !originAllowed) return null;
      } else {
        const rootSid =
          typeof this.resolveRootSessionId === "function"
            ? this.resolveRootSessionId(effSid)
            : effSid;
        const familyIds =
          typeof this.getSessionFamilyIds === "function"
            ? this.getSessionFamilyIds(rootSid)
            : [rootSid];
        const allowed = new Set([...familyIds, ...memorySessionIds]);
        if (!allowed.has(srcSid)) return null;
      }
    }

    const totalChunks = Number(src.chunk_count) || 0;
    try {
      this.db.prepare("UPDATE sources SET accessed_ts = ? WHERE id = ?").run(Date.now(), src.id);
    } catch {}

    if (totalChunks <= 0 || rawOrd >= totalChunks) {
      return {
        sourceId: src.id,
        label: src.label,
        kind: src.kind,
        chunkCount: totalChunks,
        ord: rawOrd,
        startOrd: rawOrd,
        endOrd: rawOrd,
        hasPrev: false,
        hasNext: false,
        chunks: []
      };
    }

    const startOrd = Math.max(0, rawOrd - effCtx);
    const endOrd = Math.min(totalChunks - 1, rawOrd + effCtx);
    const rows = this.db
      .prepare(
        "SELECT ord, body, title FROM chunks WHERE source_id = ? AND ord >= ? AND ord <= ? ORDER BY ord ASC"
      )
      .all(src.id, startOrd, endOrd);

    return {
      sourceId: src.id,
      label: src.label,
      kind: src.kind,
      chunkCount: totalChunks,
      ord: rawOrd,
      startOrd,
      endOrd,
      hasPrev: startOrd > 0,
      hasNext: endOrd < totalChunks - 1,
      chunks: rows.map((r) => ({
        ord: r.ord,
        title: r.title || src.label || src.id,
        body: r.body || ""
      }))
    };
  }
}
