import fs from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { compactFailureWithErrorAnchors, isFailureAnchorLine, truncateTailUtf8Safe } from "./failure-anchors.js";
import { truncateUtf8Safe as truncateUtf8 } from "./stable-json.js";
import { getConfigSnapshot } from "./config.js";
import { executeCode, inferLanguageFromFile, resolveExecTimeoutMs, runProcess, OUTPUT_CAP } from "./executor.js";
import { isWorkspacePathIgnored, loadAntigravityIgnore, matchPathGlob } from "./ignore-rules.js";
import { DEFAULT_EXEMPT_EXTENSIONS, SNIPPET_MAX_BYTES } from "./store.js";
import {
  detectSensitiveFile,
  getSensitiveFileGuardMode,
  isSecretRedactionEnabled,
  redactSecrets,
  sanitizeUrlForDisplay,
  validateFetchTarget
} from "./security.js";

async function idleWakeupDiagnostics(store, sessionId) {
  const { emptyHostIdleWakeups } = await import("./idle-wakeup-guard.js");
  const { readWatchdogLease, resolveCandidateTranscriptPath } = await import("./watchdog-lease.js");
  const specific = sessionId && !RESERVED_SESSION_SENTINELS.has(sessionId);
  const idleWakeupProtection = store.getIdleWakeupStats(specific ? sessionId : null);
  let hostIdleWakeups = emptyHostIdleWakeups();
  if (specific) {
    const tx = resolveCandidateTranscriptPath(sessionId, { transcriptPath: readWatchdogLease(store, sessionId)?.transcriptPath,
      allowDefaultDb: getConfigSnapshot().sources.dbPath === "default" });
    if (tx) {
      const { readTranscriptTail, analyzeTranscriptCache } = await import("./cache-analyzer.js");
      hostIdleWakeups = analyzeTranscriptCache(readTranscriptTail(tx)).hostIdleWakeups;
    }
  }
  return { idleWakeupProtection, hostIdleWakeups };
}

const EXEC_PREVIEW_BYTES = 4096;
const MAX_INLINE_PREVIEW_BYTES = 8100; // Keep total MCP JSON response <= 8.8 KB to avoid Antigravity output.txt disk spills
const MAX_MCP_JSON_BYTES = 8700;
const MAX_FETCH_REDIRECTS = 5;
const MAX_FETCH_BODY_BYTES = 10 * 1024 * 1024;
const MAX_INDEX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_INDEX_DIR_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_INDEX_DIR_MAX_FILES = 100;
const HARD_INDEX_DIR_MAX_FILES = 500;
const MAX_INDEX_DIR_DEPTH = 10;
const INDEX_DIR_SKIP_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".next",
  "dist",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "venv"
]);
const INDEX_BINARY_EXT_SET = new Set(DEFAULT_EXEMPT_EXTENSIONS.map((e) => String(e).toLowerCase()));
const RESERVED_SESSION_SENTINELS = new Set(["all", "lifetime", "app", "default"]);

function normalizePathForCompare(p) {
  let resolved = path.resolve(String(p || ""));
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqualDir(candidatePath, rootPath) {
  const rel = path.relative(rootPath, candidatePath);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel))
  );
}

function isUnsafeBroadIndexDir(absDir) {
  let realAbs = path.resolve(String(absDir || ""));
  try {
    realAbs = fs.realpathSync(realAbs);
  } catch {}
  const norm = process.platform === "win32" ? realAbs.toLowerCase() : realAbs;
  const parsedRoot = path.parse(realAbs).root;
  const normRoot = process.platform === "win32" ? parsedRoot.toLowerCase() : parsedRoot;
  if (norm === normRoot) return true;
  const homeDir = os.homedir();
  if (homeDir && norm === normalizePathForCompare(homeDir)) return true;
  return false;
}

function hasSkippedDirSegment(relPosix) {
  if (!relPosix || typeof relPosix !== "string") return false;
  const segs = relPosix.split("/");
  for (const seg of segs) {
    if (seg && INDEX_DIR_SKIP_NAMES.has(seg.toLowerCase())) return true;
  }
  return false;
}

function collectDirectoryDocuments(
  absDir,
  {
    cwd = "",
    glob = "",
    maxFiles = DEFAULT_INDEX_DIR_MAX_FILES,
    maxFileBytes = MAX_INDEX_DIR_FILE_BYTES,
    maxTotalBytes = MAX_INDEX_FILE_BYTES,
    maxDepth = MAX_INDEX_DIR_DEPTH
  } = {}
) {
  if (isUnsafeBroadIndexDir(absDir)) {
    throw new Error(
      `Refused to index overly broad directory '${absDir}'. Pass a specific project or docs subdirectory.`
    );
  }

  let realRoot;
  try {
    realRoot = fs.realpathSync(absDir);
  } catch {
    realRoot = path.resolve(absDir);
  }
  const realRootNorm = normalizePathForCompare(realRoot);
  let realCwd = "";
  if (cwd) {
    try {
      realCwd = fs.realpathSync(cwd);
    } catch {
      realCwd = path.resolve(cwd);
    }
  }
  const hasExplicitMaxFiles =
    maxFiles !== null &&
    maxFiles !== undefined &&
    maxFiles !== "" &&
    typeof maxFiles !== "boolean" &&
    Number.isFinite(Number(maxFiles));
  const effMaxFiles = hasExplicitMaxFiles
    ? Math.min(HARD_INDEX_DIR_MAX_FILES, Math.max(1, Math.trunc(Number(maxFiles))))
    : DEFAULT_INDEX_DIR_MAX_FILES;
  const globPattern = typeof glob === "string" ? glob.trim() : "";
  const guardMode = getSensitiveFileGuardMode();
  const redactionEnabled = isSecretRedactionEnabled();

  const dirIgnore = loadAntigravityIgnore(realRoot);
  const wsIgnore =
    realCwd && normalizePathForCompare(realCwd) !== realRootNorm
      ? loadAntigravityIgnore(realCwd)
      : null;

  const isIgnoredByRules = (relPosix, absCandidate, isDir) =>
    dirIgnore.isIgnored(relPosix, isDir) ||
    Boolean(wsIgnore && isWorkspacePathIgnored(wsIgnore, realCwd, absCandidate, isDir));

  const documents = [];
  const visitedDirs = new Set([realRootNorm]);
  const skipped = {
    ignored: 0,
    binary: 0,
    sensitive: 0,
    tooLarge: 0,
    symlink: 0,
    glob: 0
  };
  let totalBytes = 0;
  let redactedSecrets = 0;
  let sensitiveFilesIncluded = 0;
  let truncatedByMaxFiles = false;
  let truncatedByBytes = false;

  const walk = (curDir, relPrefix, depth) => {
    if (truncatedByMaxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const ent of entries) {
      if (truncatedByMaxFiles) return;
      const full = path.join(curDir, ent.name);
      const relPosix = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;

      let lstat;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }

      let targetReal = full;
      let effectiveStat = lstat;
      const isSymlink = lstat.isSymbolicLink();
      if (isSymlink) {
        try {
          targetReal = fs.realpathSync(full);
          if (!isInsideOrEqualDir(normalizePathForCompare(targetReal), realRootNorm)) {
            skipped.symlink += 1;
            continue;
          }
          effectiveStat = fs.statSync(targetReal);
        } catch {
          skipped.symlink += 1;
          continue;
        }
      }
      const targetRelPosix = path.relative(realRoot, targetReal).replace(/\\/g, "/");
      const hasAliasRel = Boolean(targetRelPosix && targetRelPosix !== relPosix);

      const isDir = effectiveStat.isDirectory();
      if (isDir) {
        if (
          INDEX_DIR_SKIP_NAMES.has(ent.name.toLowerCase()) ||
          (hasAliasRel && hasSkippedDirSegment(targetRelPosix))
        ) {
          skipped.ignored += 1;
          continue;
        }
        if (
          isIgnoredByRules(relPosix, full, true) ||
          (hasAliasRel && isIgnoredByRules(targetRelPosix, targetReal, true))
        ) {
          skipped.ignored += 1;
          continue;
        }
        if (depth >= maxDepth) {
          skipped.ignored += 1;
          continue;
        }
        const dirKey = normalizePathForCompare(targetReal);
        if (visitedDirs.has(dirKey)) {
          skipped.symlink += 1;
          continue;
        }
        visitedDirs.add(dirKey);
        walk(targetReal, relPosix, depth + 1);
        continue;
      }

      if (!effectiveStat.isFile()) continue;

      if (
        (hasAliasRel && hasSkippedDirSegment(targetRelPosix)) ||
        isIgnoredByRules(relPosix, full, false) ||
        (hasAliasRel && isIgnoredByRules(targetRelPosix, targetReal, false))
      ) {
        skipped.ignored += 1;
        continue;
      }

      if (globPattern && !matchPathGlob(globPattern, relPosix)) {
        skipped.glob += 1;
        continue;
      }

      const ext = path.extname(ent.name).toLowerCase();
      if (ext && INDEX_BINARY_EXT_SET.has(ext)) {
        skipped.binary += 1;
        continue;
      }

      const sensDirect = detectSensitiveFile(full);
      const sensReal =
        targetReal !== full ? detectSensitiveFile(targetReal) : { sensitive: false, reason: null };
      const sens = sensDirect.sensitive ? sensDirect : sensReal;
      if (sens.sensitive && guardMode === "deny") {
        skipped.sensitive += 1;
        continue;
      }

      if (effectiveStat.size === 0) continue;
      if (effectiveStat.size > maxFileBytes) {
        skipped.tooLarge += 1;
        continue;
      }
      if (documents.length >= effMaxFiles) {
        truncatedByMaxFiles = true;
        return;
      }
      if (totalBytes + effectiveStat.size > maxTotalBytes) {
        skipped.tooLarge += 1;
        truncatedByBytes = true;
        continue;
      }

      let buf;
      try {
        buf = fs.readFileSync(targetReal);
      } catch {
        continue;
      }
      const probeLen = Math.min(buf.length, 4096);
      if (buf.subarray(0, probeLen).includes(0)) {
        skipped.binary += 1;
        continue;
      }

      const decoded = buf.toString("utf8");
      const redacted = redactSecrets(decoded);
      redactedSecrets += redacted.redactedCount || 0;
      if (sens.sensitive) sensitiveFilesIncluded += 1;

      const textBytes = Buffer.byteLength(redacted.text, "utf8");
      if (totalBytes + textBytes > maxTotalBytes) {
        skipped.tooLarge += 1;
        truncatedByBytes = true;
        continue;
      }

      totalBytes += textBytes;
      documents.push({ relPath: relPosix, content: redacted.text });
    }
  };

  walk(realRoot, "", 0);

  let sensitiveFileWarning = null;
  if (sensitiveFilesIncluded > 0) {
    sensitiveFileWarning = redactionEnabled
      ? `Indexed ${sensitiveFilesIncluded} sensitive-pattern file(s); detected credentials were redacted before indexing.`
      : `Indexed ${sensitiveFilesIncluded} sensitive-pattern file(s); warning: secret redaction is currently disabled.`;
  }

  return {
    documents,
    skipped,
    totalBytes,
    redactedSecrets,
    sensitiveFileWarning,
    truncatedByMaxFiles,
    truncatedByBytes
  };
}

let _mcpElMonitor = null;
let _mcpElEnabled = false;
let _mcpElExitHooked = false;

function ensureMcpEventLoopMonitor() {
  if (_mcpElMonitor && _mcpElEnabled) return _mcpElMonitor;
  try {
    if (!_mcpElMonitor && typeof monitorEventLoopDelay === "function") {
      _mcpElMonitor = monitorEventLoopDelay({ resolution: 20 });
    }
    if (_mcpElMonitor && !_mcpElEnabled) {
      _mcpElMonitor.enable();
      _mcpElEnabled = true;
    }
    if (!_mcpElExitHooked) {
      _mcpElExitHooked = true;
      process.once("exit", () => {
        if (_mcpElMonitor && _mcpElEnabled) {
          try {
            _mcpElMonitor.disable();
          } catch {}
          _mcpElEnabled = false;
        }
      });
    }
  } catch {
    _mcpElMonitor = null;
    _mcpElEnabled = false;
  }
  return _mcpElMonitor;
}

function getCompactEventLoopSnapshot() {
  const mon = ensureMcpEventLoopMonitor();
  const toMs = (ns) => {
    const n = Number(ns);
    return Number.isFinite(n) && n > 0 ? Number((n / 1e6).toFixed(2)) : 0;
  };
  try {
    if (mon && Number(mon.count) > 0) {
      return {
        p50Ms: toMs(mon.percentile(50)),
        p95Ms: toMs(mon.percentile(95)),
        maxMs: toMs(mon.max)
      };
    }
  } catch {}
  return { p50Ms: 0, p95Ms: 0, maxMs: 0 };
}

function isAnonymousSession(id) {
  return id === "default" || /^workspace:[a-f0-9]{64}$/.test(id);
}

export function normalizeSessionId(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (/[\x00-\x1f\x7f\\/]/.test(trimmed)) return null;
  if (RESERVED_SESSION_SENTINELS.has(trimmed.toLowerCase())) return null;
  return trimmed;
}

function expandArgPath(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  while (s.length >= 2) {
    const q = s[0];
    if ((q === '"' || q === "'") && s[s.length - 1] === q) {
      const inner = s.slice(1, -1);
      if (inner.includes(q)) break;
      s = inner.trim();
      continue;
    }
    break;
  }
  if (!s) return "";
  const joinExpandedTail = (base, rawTail) => {
    const segs = String(rawTail || "").split(/[\\/]+/).filter(Boolean);
    return segs.length > 0 ? path.join(base, ...segs) : base;
  };
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s);
    } catch {
      return s;
    }
  } else if (s === "~") {
    s = os.homedir();
  } else if (s.startsWith("~/") || s.startsWith("~\\")) {
    s = joinExpandedTail(os.homedir(), s.slice(2));
  } else {
    const tmpMatch = s.match(
      /^(?:\$\{(?:env:)?(?:TMPDIR|TEMP|TMP)\}|\$(?:env:)?(?:TMPDIR|TEMP|TMP)|%(?:TEMP|TMP)%)(?=$|[\\/])(.*)$/i
    );
    if (tmpMatch) {
      s = joinExpandedTail(os.tmpdir(), tmpMatch[1]);
    } else {
      const homeMatch = s.match(
        /^(?:\$\{(?:env:)?(?:HOME|USERPROFILE)\}|\$(?:env:)?(?:HOME|USERPROFILE)|%(?:HOME|USERPROFILE)%)(?=$|[\\/])(.*)$/i
      );
      if (homeMatch) {
        s = joinExpandedTail(os.homedir(), homeMatch[1]);
      } else {
        const localAppMatch = s.match(
          /^(?:\$\{(?:env:)?LOCALAPPDATA\}|\$(?:env:)?LOCALAPPDATA|%LOCALAPPDATA%)(?=$|[\\/])(.*)$/i
        );
        if (localAppMatch) {
          const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
          s = joinExpandedTail(base, localAppMatch[1]);
        }
      }
    }
  }
  return s;
}

const MAX_INTENT_LABEL_BYTES = 240;

function resolveIntentText(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const collapsed = candidate.replace(/\s+/g, " ").trim();
      if (collapsed) return truncateUtf8(collapsed, MAX_INTENT_LABEL_BYTES);
    }
  }
  return "";
}

function resolveCallCwd(
  argCwd,
  fallbackCwd,
  { requireConfirmedWorkspace = false, workspaceConfirmed = true } = {}
) {
  const base = fallbackCwd || process.cwd();
  const cleanedArg = expandArgPath(argCwd);
  if (!cleanedArg) {
    if (requireConfirmedWorkspace && !workspaceConfirmed) {
      throw new Error(
        `Workspace root could not be determined from server cwd '${base}'. Pass the active workspace absolute path in 'cwd'.`
      );
    }
    return base;
  }
  if (!path.isAbsolute(cleanedArg) && requireConfirmedWorkspace && !workspaceConfirmed) {
    throw new Error(
      `Workspace root could not be determined from server cwd '${base}'. Pass the active workspace absolute path in 'cwd'.`
    );
  }
  const resolved = path.resolve(base, cleanedArg);
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`Working directory not found: ${argCwd}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${argCwd}`);
  }
  return resolved;
}

let jsonCrusherMod = undefined;
async function getJsonCrusher() {
  if (jsonCrusherMod === undefined) {
    try {
      jsonCrusherMod = await import("./json-crusher.js");
    } catch {
      jsonCrusherMod = null;
    }
  }
  return jsonCrusherMod;
}

const OUTPUT_GAP = "\n... [middle output omitted] ...\n";
const CAPTURE_GAP = "\n... [capture limit: middle bytes not retained] ...\n";

function executionPreview(text, budget) {
  if (budget <= 0) return "";
  if (Buffer.byteLength(text) <= budget) return text;
  const gap = budget >= 240 ? OUTPUT_GAP : "...";
  if (budget < gap.length + 2) return truncateUtf8(text, budget);
  const frame = (middle) => {
    const available = budget - Buffer.byteLength(middle);
    const headBytes = Math.ceil(available / 2);
    return truncateUtf8(text, headBytes) + middle + truncateTailUtf8Safe(text, available - headBytes);
  };
  // A tight per-command share still needs its opening and exit status.
  if (budget < 240) return frame(gap);
  const anchored = text.length <= 1024 * 1024 ? compactFailureWithErrorAnchors(text, budget) : null;
  const preview = anchored ?? frame(gap);
  // Scan without splitting the complete capture into potentially millions of
  // lines. Keep the earliest and latest warnings and failures in source order.
  const signal = /\b(?:warn(?:ings?)?|error|err|failed|failure|fatal|panic|traceback|exception|not ok|timed out|[A-Z]\w*(?:Error|Exception))\b/gi;
  const first = new Map();
  const last = new Map();
  for (let match; (match = signal.exec(text));) {
    const newline = text.indexOf("\n", signal.lastIndex);
    const end = newline < 0 ? text.length : newline;
    const start = Math.max(text.lastIndexOf("\n", match.index) + 1, match.index - 80);
    const line = text.slice(start, Math.min(end, match.index + 240)).trim();
    signal.lastIndex = end + 1;
    const kind = isFailureAnchorLine(line, { includeTimeout: true }) ? "error" : /^warn/i.test(match[0]) ? "warn" : "";
    if (!kind) continue;
    const evidence = { start, line };
    if (!first.has(kind)) first.set(kind, evidence);
    last.set(kind, evidence);
  }
  const selected = [...new Set([...first.values(), ...last.values()])].sort((a, b) => a.start - b.start);
  if (selected.every(({ line }) => preview.includes(line))) return preview;
  const lineBudget = Math.floor((budget / 2 - selected.length) / selected.length);
  const details = selected.map(({ line }) => truncateUtf8(line, lineBudget)).join("\n");
  return frame(gap + details + gap);
}

function capturedStream(prefix, tail, budget) {
  if (!tail) return prefix || "";
  return truncateUtf8(prefix, budget - Buffer.byteLength(tail)) + CAPTURE_GAP + tail;
}

function batchPreview(sections, budget, separator) {
  const joinedBytes = sections.reduce((sum, part) => sum + Buffer.byteLength(part), 0)
    + Math.max(0, sections.length - 1) * separator.length;
  if (joinedBytes <= budget) return sections.join(separator);
  let available = budget - Math.max(0, sections.length - 1) * separator.length;
  if (available < sections.length) return executionPreview(sections.join(separator), budget);
  const ordered = sections.map((text, i) => ({ i, bytes: Buffer.byteLength(text) })).sort((a, b) => a.bytes - b.bytes);
  const rendered = new Array(sections.length);
  for (const [rank, { i, bytes }] of ordered.entries()) {
    const share = Math.min(bytes, Math.floor(available / (ordered.length - rank)));
    rendered[i] = executionPreview(sections[i], share);
    available -= Buffer.byteLength(rendered[i]);
  }
  return rendered.join(separator);
}

function measureToolResult(obj) {
  const prettyBytes = Buffer.byteLength(JSON.stringify(obj, null, 2));
  const wireEnvelope = JSON.stringify({
    jsonrpc: "2.0",
    id: "00000000-0000-0000-0000-000000000000",
    result: { content: [{ type: "text", text: JSON.stringify(obj) }], isError: false }
  });
  return Math.max(prettyBytes, Buffer.byteLength(wireEnvelope) + 1);
}

/** Bound both pretty-printed JSON and its double-encoded wire envelope. */
export function capSerializedJsonField(obj, fieldName, rawBody, suffix = "", maxJsonBytes = MAX_MCP_JSON_BYTES, preview = truncateUtf8) {
  obj[fieldName] = `${rawBody}${suffix}`;
  const measure = () => measureToolResult(obj);
  if (measure() <= maxJsonBytes) {
    return { truncatedForJson: false, keptBody: rawBody };
  }
  const rawBytes = Buffer.byteLength(rawBody, "utf8");
  let lo = 0;
  let hi = rawBytes;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = preview(rawBody, mid);
    obj[fieldName] = `${candidate}${suffix}`;
    if (measure() <= maxJsonBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  obj[fieldName] = `${best}${suffix}`;
  return { truncatedForJson: true, keptBody: best };
}

const MAX_TOOL_CALL_WIRE_BYTES = 8800;

function truncateUtf8ForWire(text, maxBytes) {
  if (maxBytes <= 0 || !text) return "";
  const buf = Buffer.from(String(text), "utf8");
  if (buf.length <= maxBytes) return String(text);
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  if (end > 0) {
    let start = end - 1;
    while (start > 0 && (buf[start] & 0xc0) === 0x80) start -= 1;
    const lead = buf[start];
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    if (end - start < seqLen) end = start;
  }
  return buf.subarray(0, end).toString("utf8");
}

function binarySearchWireUtf8(rawText, suffix, fitsFn, preview = truncateUtf8ForWire) {
  const totalBytes = Buffer.byteLength(rawText, "utf8");
  let lo = 0;
  let hi = totalBytes;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = preview(rawText, mid);
    if (fitsFn(`${candidate}${suffix}`)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (fitsFn(`${best}${suffix}`)) return `${best}${suffix}`;
  let sLo = 0;
  let sHi = Buffer.byteLength(suffix, "utf8");
  let sBest = "";
  while (sLo <= sHi) {
    const mid = (sLo + sHi) >> 1;
    const cand = truncateUtf8ForWire(suffix, mid);
    if (fitsFn(cand)) {
      sBest = cand;
      sLo = mid + 1;
    } else {
      sHi = mid - 1;
    }
  }
  return sBest;
}

function shortenTailPathForWire(p, maxBytes = 120) {
  const s = String(p || "");
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  const buf = Buffer.from(s, "utf8");
  const keepBytes = Math.max(8, maxBytes - 3);
  let start = Math.max(0, buf.length - keepBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  const tail = buf.subarray(start).toString("utf8").replace(/^\uFFFD+/, "");
  return `...${tail}`;
}

function cloneCheckpointForBudget(cp) {
  if (!cp || typeof cp !== "object") return null;
  const cloneSlot = (slot) => {
    if (!slot || typeof slot !== "object") return null;
    const copy = { ...slot };
    if (Array.isArray(slot.unresolvedFailures)) {
      copy.unresolvedFailures = slot.unresolvedFailures.map((f) =>
        f && typeof f === "object"
          ? {
              ...f,
              ...(Array.isArray(f.batchKeys) ? { batchKeys: [...f.batchKeys] } : {}),
              ...(Array.isArray(f.batchCommands) ? { batchCommands: [...f.batchCommands] } : {})
            }
          : f
      );
      if (copy.unresolvedFailures.length > 0) {
        copy.unresolvedCount = Math.max(copy.unresolvedFailures.length, Number(copy.unresolvedCount) || 0);
      }
    }
    if (Array.isArray(slot.batchKeys)) copy.batchKeys = [...slot.batchKeys];
    if (Array.isArray(slot.batchCommands)) copy.batchCommands = [...slot.batchCommands];
    if (Array.isArray(slot.batchNames)) copy.batchNames = [...slot.batchNames];
    if (slot.previousFailure && typeof slot.previousFailure === "object") {
      copy.previousFailure = { ...slot.previousFailure };
    }
    return copy;
  };
  return {
    ...cp,
    modifiedFiles: Array.isArray(cp.modifiedFiles) ? [...cp.modifiedFiles] : [],
    lastTest: cloneSlot(cp.lastTest),
    lastBuild: cloneSlot(cp.lastBuild)
  };
}

function buildCompactCheckSlot(slot, { minimal = false } = {}) {
  if (!slot || typeof slot !== "object") return null;
  const count = Array.isArray(slot.unresolvedFailures)
    ? Math.max(slot.unresolvedFailures.length, Number(slot.unresolvedCount) || 0)
    : Number.isFinite(Number(slot.unresolvedCount))
      ? Number(slot.unresolvedCount)
      : 0;
  return {
    ...(slot.ok !== undefined ? { ok: Boolean(slot.ok) } : {}),
    ...(slot.outcome ? { outcome: slot.outcome } : {}),
    ...(slot.exitCode !== undefined ? { exitCode: slot.exitCode } : {}),
    ...(slot.timedOut ? { timedOut: true } : {}),
    ...(!minimal && typeof slot.command === "string" && slot.command
      ? { command: truncateUtf8ForWire(slot.command, 64) }
      : {}),
    ...(count > 0 ? { unresolvedCount: count } : {}),
    ...(!minimal && slot.at ? { at: slot.at } : {})
  };
}

function buildCompactCheckpointSummary(cp, { maxFiles = 5, maxPathBytes = 80, minimalSlots = false } = {}) {
  if (!cp || typeof cp !== "object") return undefined;
  const rawFiles = Array.isArray(cp.modifiedFiles) ? cp.modifiedFiles : [];
  const files = maxFiles > 0 ? rawFiles.slice(0, maxFiles).map((p) => shortenTailPathForWire(p, maxPathBytes)) : [];
  const fileCount = Number.isFinite(Number(cp.modifiedFileCount)) ? Number(cp.modifiedFileCount) : rawFiles.length;
  return {
    modifiedFiles: files,
    modifiedFileCount: fileCount,
    ...(files.length < rawFiles.length ? { modifiedFilesTruncated: true } : {}),
    lastTest: cp.lastTest ? buildCompactCheckSlot(cp.lastTest, { minimal: minimalSlots }) : null,
    lastBuild: cp.lastBuild ? buildCompactCheckSlot(cp.lastBuild, { minimal: minimalSlots }) : null,
    ...(cp.updatedAt ? { updatedAt: cp.updatedAt } : {})
  };
}

/**
 * Priority-ordered progressive compaction for sessionCheckpoint:
 * preserves modifiedFiles/modifiedFileCount + lastTest/lastBuild status & unresolvedCount first,
 * allocating remaining wire bytes to error details before ever trimming modifiedFiles.
 */
function compactSessionCheckpointForBudget(cp, isOverBudget) {
  if (!cp || typeof cp !== "object") return;
  const slotKeys = ["lastTest", "lastBuild"];
  const slots = () => slotKeys.map((k) => cp[k]).filter((s) => s && typeof s === "object");

  for (const slot of slots()) {
    if (Array.isArray(slot.unresolvedFailures) && slot.unresolvedFailures.length > 0) {
      slot.unresolvedCount = Math.max(slot.unresolvedFailures.length, Number(slot.unresolvedCount) || 0);
    }
  }
  if (!isOverBudget()) return;

  // Stage 2a: Strip heavy auxiliary batch/previousFailure metadata on slots and unresolvedFailures items
  for (const slot of slots()) {
    delete slot.batchCommands;
    delete slot.batchKeys;
    delete slot.batchNames;
    delete slot.previousFailure;
  }
  if (!isOverBudget()) return;

  for (const slot of slots()) {
    if (!Array.isArray(slot.unresolvedFailures)) continue;
    for (const item of slot.unresolvedFailures) {
      if (!item || typeof item !== "object") continue;
      delete item.batchCommands;
      delete item.batchKeys;
      delete item.batchNames;
      delete item.checkKey;
      delete item.ruleId;
    }
  }
  if (!isOverBudget()) return;

  // Stage 2b: Progressively shrink/drop unresolvedFailures[].failureExcerpt -> summary -> command
  const shrinkUnresolvedField = (field, byteSteps, deleteAfter = true) => {
    for (const cap of byteSteps) {
      if (!isOverBudget()) return true;
      let changed = false;
      for (const slot of slots()) {
        if (!Array.isArray(slot.unresolvedFailures)) continue;
        for (const item of slot.unresolvedFailures) {
          if (!item || typeof item !== "object" || typeof item[field] !== "string") continue;
          const nextVal = truncateUtf8ForWire(item[field], cap);
          if (nextVal !== item[field]) {
            item[field] = nextVal;
            changed = true;
          }
        }
      }
      if (changed && !isOverBudget()) return true;
    }
    if (deleteAfter && isOverBudget()) {
      for (const slot of slots()) {
        if (!Array.isArray(slot.unresolvedFailures)) continue;
        for (const item of slot.unresolvedFailures) {
          if (item && typeof item === "object" && field in item) {
            delete item[field];
          }
        }
      }
      if (!isOverBudget()) return true;
    }
    return !isOverBudget();
  };

  if (shrinkUnresolvedField("failureExcerpt", [180, 80], true)) return;
  if (shrinkUnresolvedField("summary", [120, 60], true)) return;
  if (shrinkUnresolvedField("command", [96, 48], true)) return;
  if (shrinkUnresolvedField("name", [80, 48], false)) return;

  // Stage 2c: Pop oldest unresolvedFailures items fairly across lastTest & lastBuild (keeping unresolvedCount!)
  while (isOverBudget()) {
    let pick = null;
    for (const slot of slots()) {
      if (Array.isArray(slot.unresolvedFailures) && slot.unresolvedFailures.length > 0) {
        if (!pick || slot.unresolvedFailures.length > pick.unresolvedFailures.length) {
          pick = slot;
        }
      }
    }
    if (!pick) break;
    pick.unresolvedFailures.pop();
  }
  if (!isOverBudget()) return;

  for (const slot of slots()) {
    if (Array.isArray(slot.unresolvedFailures) && slot.unresolvedFailures.length === 0) {
      delete slot.unresolvedFailures;
    }
  }
  if (!isOverBudget()) return;

  // Stage 3: Shrink/drop top-level lastTest/lastBuild failureExcerpt -> summary -> command
  const shrinkTopSlotField = (field, byteSteps, deleteAfter = true) => {
    for (const cap of byteSteps) {
      if (!isOverBudget()) return true;
      let changed = false;
      for (const slot of slots()) {
        if (typeof slot[field] !== "string") continue;
        const nextVal = truncateUtf8ForWire(slot[field], cap);
        if (nextVal !== slot[field]) {
          slot[field] = nextVal;
          changed = true;
        }
      }
      if (changed && !isOverBudget()) return true;
    }
    if (deleteAfter && isOverBudget()) {
      for (const slot of slots()) {
        if (field in slot) delete slot[field];
      }
      if (!isOverBudget()) return true;
    }
    return !isOverBudget();
  };

  if (shrinkTopSlotField("failureExcerpt", [240, 100], true)) return;
  if (shrinkTopSlotField("summary", [180, 64], true)) return;
  if (shrinkTopSlotField("command", [120, 64, 32], true)) return;

  for (const slot of slots()) {
    delete slot.checkKey;
    delete slot.ruleId;
    delete slot.sourceId;
    delete slot.missingDetails;
    delete slot.missingFailureCount;
    delete slot.batchTotalCount;
  }
  if (!isOverBudget()) return;

  // Stage 4: Shorten modifiedFiles paths; only as last resort trim oldest modifiedFiles while keeping modifiedFileCount
  if (Array.isArray(cp.modifiedFiles) && cp.modifiedFiles.length > 0) {
    for (const pathCap of [120, 64, 40]) {
      if (!isOverBudget()) return;
      cp.modifiedFiles = cp.modifiedFiles.map((p) => shortenTailPathForWire(p, pathCap));
    }
    while (cp.modifiedFiles.length > 0 && isOverBudget()) {
      cp.modifiedFiles.pop();
      cp.modifiedFilesTruncated = true;
    }
  }
}

/**
 * Enforce an absolute UTF-8 byte ceiling (default 8,800 B) on the complete outbound
 * JSON-RPC line (`JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n"`), covering
 * double-escaped `content[0].text`, `structuredContent` dual payloads, and `isError` replies.
 */
export function enforceToolCallWireBudget(id, response, maxWireBytes = MAX_TOOL_CALL_WIRE_BYTES) {
  const measureLine = (resObj) =>
    Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", id, result: resObj }) + "\n", "utf8");

  if (!response || typeof response !== "object" || measureLine(response) <= maxWireBytes) {
    return response;
  }

  const next = {
    ...response,
    ...(Array.isArray(response.content)
      ? { content: response.content.map((item) => (item && typeof item === "object" ? { ...item } : item)) }
      : {})
  };

  if (next.structuredContent !== undefined && measureLine(next) > maxWireBytes) {
    if (next.structuredContent && typeof next.structuredContent === "object") {
      next.structuredContent = { kind: next.structuredContent.kind || "diagnostics", wireTruncated: true };
      if (measureLine(next) > maxWireBytes) {
        delete next.structuredContent;
      }
    } else {
      delete next.structuredContent;
    }
  }

  if (measureLine(next) <= maxWireBytes) {
    return next;
  }

  const firstTextItem = Array.isArray(next.content)
    ? next.content.find((item) => item && item.type === "text" && typeof item.text === "string")
    : null;

  if (firstTextItem) {
    let parsed = null;
    try {
      const maybe = JSON.parse(firstTextItem.text);
      if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
        parsed = maybe;
      }
    } catch {}

    if (parsed) {
      const setJsonText = (obj) => {
        firstTextItem.text = JSON.stringify(obj);
        return measureLine(next) <= maxWireBytes;
      };
      const truncSuffix = parsed.sourceId
        ? `\n... [wire-capped <=8.8 KB; use ctx_search(sourceId: "${parsed.sourceId}")]`
        : "\n... [wire-capped <=8.8 KB]";

      const origCheckpoint =
        parsed.sessionCheckpoint && typeof parsed.sessionCheckpoint === "object"
          ? cloneCheckpointForBudget(parsed.sessionCheckpoint)
          : null;

      // Preserve recovery checkpoint payloads cleanly before generic string/array fallback
      if (parsed.sessionCheckpoint && typeof parsed.sessionCheckpoint === "object") {
        parsed.wireTruncated = true;
        for (const lowPriArr of ["recentEvents", "recentSources"]) {
          if (Array.isArray(parsed[lowPriArr])) {
            while (parsed[lowPriArr].length > 0 && !setJsonText(parsed)) {
              parsed[lowPriArr].pop();
            }
          }
        }
        if (measureLine(next) > maxWireBytes) {
          compactSessionCheckpointForBudget(parsed.sessionCheckpoint, () => !setJsonText(parsed));
        }
        if (setJsonText(parsed)) {
          return next;
        }
      }

      const protectedIdentityKeys = new Set(["sessionId", "sourceId", "executionReceipt"]);
      const preferredFields = ["output", "content", "summary", "brief", "snippet", "text", "error"];
      const stringKeys = Object.keys(parsed)
        .filter((k) => !protectedIdentityKeys.has(k) && typeof parsed[k] === "string" && parsed[k].length > 0)
        .sort((a, b) => {
          const ai = preferredFields.indexOf(a);
          const bi = preferredFields.indexOf(b);
          if (ai >= 0 || bi >= 0) return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi);
          return parsed[b].length - parsed[a].length;
        });

      for (const key of stringKeys) {
        if (measureLine(next) <= maxWireBytes) break;
        const origVal = parsed[key];
        if (key === "output" && parsed.crushedJson) {
          // A large JSON-RPC id can consume more space than the tool's probe
          // reserved. Keep the output parseable for its advertised format.
          try {
            const obj = JSON.parse(origVal);
            parsed.output = JSON.stringify(obj);
            parsed.returnedBytes = Buffer.byteLength(parsed.output);
            parsed.wireTruncated = true;
            if (!setJsonText(parsed)) {
              parsed.output = JSON.stringify({ _crushed: true, rawBytes: parsed.rawBytes, sourceId: parsed.sourceId });
              parsed.returnedBytes = Buffer.byteLength(parsed.output);
              setJsonText(parsed);
            }
            continue;
          } catch {}
        }
        parsed[key] = binarySearchWireUtf8(origVal, truncSuffix, (cand) => {
          parsed[key] = cand;
          if (Object.prototype.hasOwnProperty.call(parsed, "returnedBytes")) {
            parsed.returnedBytes = Buffer.byteLength(cand, "utf8");
          }
          parsed.wireTruncated = true;
          return setJsonText(parsed);
        }, key === "output" || key === "content" ? executionPreview : truncateUtf8ForWire);
        if (Object.prototype.hasOwnProperty.call(parsed, "returnedBytes")) {
          parsed.returnedBytes = Buffer.byteLength(parsed[key], "utf8");
        }
        parsed.wireTruncated = true;
        setJsonText(parsed);
      }

      const arrayKeys = Object.keys(parsed)
        .filter((k) => Array.isArray(parsed[k]) && parsed[k].length > 0)
        .sort((a, b) => JSON.stringify(parsed[b]).length - JSON.stringify(parsed[a]).length);
      for (const arrKey of arrayKeys) {
        if (measureLine(next) <= maxWireBytes) break;
        const origArr = parsed[arrKey];
        parsed.wireTruncated = true;
        while (origArr.length > 0 && !setJsonText(parsed)) {
          origArr.pop();
          if ((arrKey === "hits" || arrKey === "chunks") && typeof parsed.returned === "number") {
            parsed.returned = origArr.length;
          }
        }
      }

      if (measureLine(next) > maxWireBytes) {
        const cpSource = origCheckpoint || (parsed.sessionCheckpoint && typeof parsed.sessionCheckpoint === "object" ? parsed.sessionCheckpoint : null);
        const hasCheckpoint = Boolean(cpSource);
        const minimal = {
          ...(parsed.sessionId ? { sessionId: truncateUtf8ForWire(String(parsed.sessionId), 128) } : {}),
          ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
          ...(parsed.ok !== undefined ? { ok: parsed.ok } : {}),
          ...(parsed.exitCode !== undefined ? { exitCode: parsed.exitCode } : {}),
          ...(parsed.stats && typeof parsed.stats === "object" ? { stats: parsed.stats } : {}),
          ...(hasCheckpoint ? { sessionCheckpoint: buildCompactCheckpointSummary(cpSource) } : {}),
          wireTruncated: true
        };
        if (!setJsonText(minimal) && hasCheckpoint) {
          delete minimal.stats;
          if (!setJsonText(minimal)) {
            minimal.sessionCheckpoint = buildCompactCheckpointSummary(cpSource, {
              maxFiles: 3,
              maxPathBytes: 48,
              minimalSlots: true
            });
          }
          if (!setJsonText(minimal)) {
            minimal.sessionCheckpoint = buildCompactCheckpointSummary(cpSource, {
              maxFiles: 0,
              minimalSlots: true
            });
          }
        }
        if (!setJsonText(minimal)) {
          firstTextItem.text = binarySearchWireUtf8(JSON.stringify(minimal), "", (cand) => {
            firstTextItem.text = cand;
            return measureLine(next) <= maxWireBytes;
          });
        }
      }
      return next;
    }

    const plainSuffix = "... [truncated to <=8.8 KB wire budget]";
    firstTextItem.text = binarySearchWireUtf8(firstTextItem.text, plainSuffix, (cand) => {
      firstTextItem.text = cand;
      return measureLine(next) <= maxWireBytes;
    });
  }

  return next;
}

/**
 * Fetch URL text content with SSRF hardening:
 *  - Enforces http:/https: protocol whitelist
 *  - Resolves relative Location redirects up to maxRedirects (default 5)
 *  - Validates DNS per hop against private/loopback/link-local IPs & pins resolved IP
 */
export async function fetchUrlText(urlStr, timeoutOrOptions = 15000) {
  const opts =
    typeof timeoutOrOptions === "number"
      ? { timeoutMs: timeoutOrOptions }
      : timeoutOrOptions && typeof timeoutOrOptions === "object"
        ? timeoutOrOptions
        : {};
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 15000;
  const maxRedirects =
    Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : MAX_FETCH_REDIRECTS;
  const maxBodyBytes =
    Number.isFinite(opts.maxBodyBytes) && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : MAX_FETCH_BODY_BYTES;

  const deadline = Date.now() + timeoutMs;
  let currentUrl = String(urlStr || "").trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingBeforeDns = deadline - Date.now();
    if (remainingBeforeDns <= 0) {
      throw new Error("Request timed out");
    }

    const { parsed, pinned, pinnedRecords } = await validateFetchTarget(currentUrl, {
      ...(opts.allowPrivate !== undefined ? { allowPrivate: Boolean(opts.allowPrivate) } : {}),
      lookupFn: opts.lookupFn,
      timeoutMs: remainingBeforeDns
    });

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error("Request timed out");
    }

    const outcome = await new Promise((resolve, reject) => {
      let settled = false;
      const client = parsed.protocol === "https:" ? https : http;
      const validated = Array.isArray(pinnedRecords) && pinnedRecords.length > 0 ? pinnedRecords : [pinned];
      const pinnedLookup = (_hostname, lookupOpts, cb) => {
        const callback = typeof lookupOpts === "function" ? lookupOpts : cb;
        const wantAll = typeof lookupOpts === "object" && lookupOpts && lookupOpts.all;
        const reqFamily = typeof lookupOpts === "object" && lookupOpts ? lookupOpts.family : 0;
        const filtered =
          reqFamily === 4 || reqFamily === 6 ? validated.filter((r) => r.family === reqFamily) : validated;
        const chosen = filtered.length > 0 ? filtered : validated;
        if (wantAll) {
          callback(
            null,
            chosen.map((r) => ({ address: r.address, family: r.family }))
          );
        } else {
          callback(null, chosen[0].address, chosen[0].family);
        }
      };

      let req = null;
      const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        resolve(val);
      };
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        reject(err);
      };

      const deadlineTimer = setTimeout(() => {
        if (!settled) {
          finishReject(new Error("Request timed out"));
          if (req) req.destroy();
        }
      }, remainingMs);
      deadlineTimer.unref();

      req = client.get(
        parsed,
        {
          timeout: remainingMs,
          lookup: pinnedLookup,
          ...(opts.agent ? { agent: opts.agent } : {}),
          headers: { "User-Agent": "agy-kvguard/1.2" }
        },
        (res) => {
          const code = res.statusCode || 0;
          if (code >= 300 && code < 400) {
            const loc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
            if (!loc) {
              finishReject(new Error(`HTTP ${code} redirect missing Location header`));
              res.destroy();
              req.destroy();
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(loc, parsed).toString();
            } catch {
              finishReject(new Error(`Invalid redirect Location header: ${loc}`));
              res.destroy();
              req.destroy();
              return;
            }
            finishResolve({ redirectTo: nextUrl });
            res.destroy();
            req.destroy();
            return;
          }
          if (code >= 400) {
            finishReject(new Error(`HTTP ${code} ${res.statusMessage || ""}`.trim()));
            res.destroy();
            req.destroy();
            return;
          }
          const chunks = [];
          let total = 0;
          let truncatedByLimit = false;
          const doneBody = () => {
            let buf = Buffer.concat(chunks);
            if (truncatedByLimit && buf.length > 0) {
              let start = buf.length - 1;
              while (start > 0 && (buf[start] & 0xc0) === 0x80) {
                start -= 1;
              }
              const lead = buf[start];
              let expectedLen = 1;
              if ((lead & 0xe0) === 0xc0) expectedLen = 2;
              else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
              else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
              if (buf.length - start < expectedLen) {
                buf = buf.subarray(0, start);
              }
            }
            finishResolve({ body: buf.toString("utf8") });
          };
          res.on("data", (c) => {
            if (settled) return;
            if (total < maxBodyBytes) {
              const remain = maxBodyBytes - total;
              if (c.byteLength > remain) {
                truncatedByLimit = true;
                chunks.push(c.subarray(0, remain));
                total += remain;
              } else {
                chunks.push(c);
                total += c.byteLength;
              }
            } else {
              truncatedByLimit = true;
            }
            if (total >= maxBodyBytes) {
              truncatedByLimit = true;
              doneBody();
              res.destroy();
              req.destroy();
            }
          });
          res.on("end", doneBody);
          res.on("error", (err) => finishReject(err));
        }
      );
      req.on("error", (err) => finishReject(err));
      req.on("timeout", () => {
        finishReject(new Error("Request timed out"));
        req.destroy();
      });
    });

    if (outcome.redirectTo) {
      if (hop >= maxRedirects) {
        throw new Error(`Too many redirects (exceeded max ${maxRedirects} hops)`);
      }
      currentUrl = outcome.redirectTo;
      continue;
    }
    return outcome.body || "";
  }

  throw new Error(`Too many redirects (exceeded max ${maxRedirects} hops)`);
}

/** Render helper for ASCII bar chart */
function renderBar(ratio, width = 28) {
  const filled = Math.min(width, Math.max(0, Math.round(ratio * width)));
  const empty = width - filled;
  return `[${"=".repeat(filled)}${" ".repeat(empty)}]`;
}

/** Format size nicely */
export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Build tools registry bound to store and active context */
export function createTools({
  store,
  getCwd = () => process.cwd(),
  getWorkspaceState = null,
  getSessionId = () => "default",
  getDirectConversationId = null,
  recoveryBrainRoots = undefined,
  includeDefaultBrainRoots = true
}) {
  ensureMcpEventLoopMonitor();
  const resolveWs = () => {
    if (typeof getWorkspaceState === "function") {
      const st = getWorkspaceState();
      if (st && typeof st === "object") {
        return {
          cwd: st.cwd || getCwd(),
          confirmed: st.confirmed !== false
        };
      }
    }
    return { cwd: getCwd(), confirmed: true };
  };
  return {
    // 1. ctx_execute
    async ctx_execute({
      language = undefined,
      code = "",
      file = "",
      args = [],
      intent = "",
      summary = "",
      description = "",
      cwd: argCwd = "",
      timeoutSec = undefined,
      timeoutMs: argTimeoutMs = undefined
    } = {}) {
      const startTime = Date.now();
      const resolvedIntent = resolveIntentText(intent, summary, description);
      const expandedFile = typeof file === "string" && file.trim() ? expandArgPath(file) : "";
      const effectiveCode = expandedFile && typeof code === "string" && !code.trim() ? "" : code;
      const rawLang = typeof language === "string" ? language.trim() : "";
      const effectiveLanguage =
        rawLang || (expandedFile ? inferLanguageFromFile(expandedFile) : "") || "shell";
      const ws = resolveWs();
      const cwd = resolveCallCwd(argCwd, ws.cwd, {
        requireConfirmedWorkspace: true,
        workspaceConfirmed: ws.confirmed
      });
      const sessionId = getSessionId(cwd);

      if (expandedFile) {
        const absFile = path.isAbsolute(expandedFile)
          ? path.normalize(expandedFile)
          : path.resolve(cwd, expandedFile);
        let realAbsFile = absFile;
        try {
          realAbsFile = fs.realpathSync(absFile);
        } catch {}
        const sensDirect = detectSensitiveFile(absFile);
        const sensReal =
          realAbsFile !== absFile ? detectSensitiveFile(realAbsFile) : { sensitive: false, reason: null };
        const sens = sensDirect.sensitive ? sensDirect : sensReal;
        if (sens.sensitive && getSensitiveFileGuardMode() === "deny") {
          throw new Error(
            `Blocked executing sensitive file '${path.basename(absFile)}' (${sens.reason}) because sensitiveFileGuard is set to 'deny'.`
          );
        }
      }

      const cfgTimeoutMs = getConfigSnapshot().values.execTimeoutMs;
      const requestedTimeoutMs =
        timeoutSec !== undefined && timeoutSec !== null && timeoutSec !== "" && typeof timeoutSec !== "boolean"
          ? Number(timeoutSec) * 1000
          : argTimeoutMs;
      const effTimeoutMs = resolveExecTimeoutMs(requestedTimeoutMs, cfgTimeoutMs);

      const result = await executeCode({
        language: effectiveLanguage,
        code: effectiveCode,
        file: expandedFile,
        args,
        cwd,
        timeoutMs: effTimeoutMs
      });

      const elapsedMs = Date.now() - startTime;
      const timeoutHint = result.timedOut
        ? `\n[ctx_execute timed out after ${Math.round(effTimeoutMs / 1000)}s. For >60s builds/tests or background servers/watchers, use native run_command (WaitMsBeforeAsync <= 2000) instead of synchronous MCP.]`
        : "";
      const stdout = capturedStream(result.stdout, result.stdoutTail, result.maxBytes);
      const stderr = capturedStream(result.stderr, result.stderrTail, result.maxBytes);
      const rawCombined = stdout + (stderr ? "\n" + stderr : "") + timeoutHint;
      const rawCombinedBytes = Buffer.byteLength(rawCombined, "utf8");
      const redacted = redactSecrets(rawCombined);
      const fullOutput = redacted.text;
      const fullBytes = Buffer.byteLength(fullOutput, "utf8");
      const resultRawBytes = Number(result.rawBytes) || 0;
      const resultCapturedBytes = Number.isFinite(Number(result.capturedBytes))
        ? Number(result.capturedBytes)
        : rawCombinedBytes;
      const captureTruncated = Boolean(
        result.truncated || resultRawBytes > Math.max(rawCombinedBytes, resultCapturedBytes)
      );
      const emittedRawBytes = captureTruncated ? resultRawBytes : fullBytes;
      const markerCount = Number(Boolean(result.stdoutTail)) + Number(Boolean(result.stderrTail));
      const retainedBytes = captureTruncated
        ? Math.min(resultCapturedBytes, Buffer.byteLength(stdout) + Buffer.byteLength(stderr) - markerCount * CAPTURE_GAP.length)
        : fullBytes;
      const executionReceipt = isAnonymousSession(sessionId) ? randomBytes(16).toString("hex") : null;

      let sourceId = null;
      let deduplicated = false;
      if (fullBytes > 0) {
        const indexed = store.indexContent({
          sessionId,
          worktree: cwd,
          agent: "antigravity",
          kind: "execution",
          label: resolvedIntent || `${effectiveLanguage} script (${elapsedMs}ms)`,
          content: fullOutput,
          dedup: !isAnonymousSession(sessionId)
        });
        sourceId = indexed.sourceId;
        deduplicated = Boolean(indexed.deduplicated);
      }

      const cutoffBytes = store.getCutoff(sessionId);
      // Hard-cap preview to keep total MCP JSON response <= 8.8 KB inline (avoid Antigravity output.txt spills)
      const previewCapBytes = Math.min(
        MAX_INLINE_PREVIEW_BYTES,
        cutoffBytes > 0 ? cutoffBytes * 2 : EXEC_PREVIEW_BYTES * 2
      );

      let returnedText = fullOutput;
      let truncated = false;
      let crushedJson = false;
      if (fullBytes > previewCapBytes) {
        const crusher = await getJsonCrusher();
        if (!captureTruncated && crusher && crusher.isJsonLike(fullOutput)) {
          const initialBudget = Math.min(previewCapBytes, 6800);
          let crushed = crusher.smartCrushJson(fullOutput, {
            maxBytes: initialBudget,
            sourceId,
            captureTruncated,
            emittedRawBytes
          });
          if (crushed.crushed) {
            // Check JSON-in-JSON escaping overhead so capSerializedJsonField doesn't chop valid crushed JSON
            const probeObj = {
              ...(executionReceipt ? { executionReceipt } : {}),
              ok: result.ok,
              exitCode: result.exitCode,
              ...(result.timedOut ? { timedOut: true } : {}),
              elapsedMs,
              language: effectiveLanguage,
              intent: resolvedIntent || null,
              sourceId,
              deduplicated,
              crushedJson: true,
              rawBytes: emittedRawBytes,
              capturedBytes: retainedBytes,
              captureTruncated,
              returnedBytes: crushed.crushedBytes,
              ...(redacted.redactedCount > 0 ? { redactedSecrets: redacted.redactedCount } : {}),
              output: crushed.text
            };
            let budget = initialBudget;
            let probeBytes = measureToolResult(probeObj);
            while (probeBytes > MAX_MCP_JSON_BYTES && budget > 512) {
              budget = Math.max(512, Math.floor(budget * (MAX_MCP_JSON_BYTES - 450) / probeBytes));
              crushed = crusher.smartCrushJson(fullOutput, { maxBytes: budget, sourceId });
              probeObj.output = crushed.text;
              probeObj.returnedBytes = crushed.crushedBytes;
              probeBytes = measureToolResult(probeObj);
            }
            returnedText = crushed.text;
            crushedJson = true;
          }
        }
        if (!crushedJson) {
          returnedText = executionPreview(fullOutput, previewCapBytes);
          truncated = true;
        }
      }

      const truncSuffix = captureTruncated
        ? sourceId
          ? `\n\n... [output exceeded capture limit; captured head and tail indexed into ${sourceId}. Use ctx_search(queries: [...], sourceId: "${sourceId}") to query them]`
          : "\n\n... [output exceeded capture limit; captured head and tail only]"
        : sourceId
          ? `\n\n... [truncated to protect context window; full output indexed into ${sourceId}. Use ctx_search(queries: [...], sourceId: "${sourceId}") to query it]`
          : "\n\n... [truncated to protect context window]";

      const responseObj = {
        ...(executionReceipt ? { executionReceipt } : {}),
        ok: result.ok,
        exitCode: result.exitCode,
        ...(result.timedOut ? { timedOut: true } : {}),
        elapsedMs,
        language: effectiveLanguage,
        intent: resolvedIntent || null,
        sourceId,
        deduplicated,
        ...(crushedJson ? { crushedJson: true } : {}),
        rawBytes: emittedRawBytes,
        capturedBytes: retainedBytes,
        captureTruncated,
        returnedBytes: Buffer.byteLength(returnedText, "utf8"),
        ...(redacted.redactedCount > 0 ? { redactedSecrets: redacted.redactedCount } : {}),
        output: ""
      };

      const needsSuffix = truncated || (captureTruncated && !crushedJson);
      const cappedExec = capSerializedJsonField(
        responseObj,
        "output",
        returnedText,
        needsSuffix ? truncSuffix : "",
        MAX_MCP_JSON_BYTES, executionPreview
      );
      if (cappedExec.truncatedForJson && !needsSuffix) {
        const reCapped = capSerializedJsonField(
          responseObj,
          "output",
          returnedText,
          truncSuffix,
          MAX_MCP_JSON_BYTES, executionPreview
        );
        returnedText = reCapped.keptBody;
        truncated = true;
      } else {
        returnedText = cappedExec.keptBody;
      }

      const returnedBytes = Buffer.byteLength(returnedText, "utf8");
      responseObj.returnedBytes = returnedBytes;

      store.recordEvent({
        sessionId,
        worktree: cwd,
        agent: "antigravity",
        kind: "execution",
        tool: "ctx_execute",
        executionReceipt,
        sourceId,
        key: effectiveLanguage,
        path: expandedFile || null,
        ok: result.ok ? 1 : 0,
        exitCode: result.exitCode,
        bytes: emittedRawBytes,
        body: returnedText,
        sandboxBytes: emittedRawBytes,
        returnedBytes
      });

      return responseObj;
    },

    // 2. ctx_batch
    async ctx_batch({ commands = [], queries = [], cwd: argCwd = "" } = {}) {
      const ws = resolveWs();
      const cwd = resolveCallCwd(argCwd, ws.cwd, {
        requireConfirmedWorkspace: true,
        workspaceConfirmed: ws.confirmed
      });
      const sessionId = getSessionId(cwd);
      const cmdList = Array.isArray(commands) ? commands : [commands];
      const outputs = [];
      let captureByteDelta = 0;
      const effTimeoutMs = resolveExecTimeoutMs(undefined, getConfigSnapshot().values.execTimeoutMs);

      for (const cmd of cmdList) {
        if (!cmd) continue;
        const res = await executeCode({ language: "shell", code: cmd, cwd, timeoutMs: effTimeoutMs });
        const stdout = capturedStream(res.stdout, res.stdoutTail, res.maxBytes);
        const stderr = capturedStream(res.stderr, res.stderrTail, res.maxBytes);
        const text = `=== Command: ${cmd} (exit: ${res.exitCode}) ===\n${stdout}${stderr ? "\n[stderr]\n" + stderr : ""}\n`;
        if (res.truncated) captureByteDelta += res.rawBytes - Buffer.byteLength(stdout) - Buffer.byteLength(stderr);
        outputs.push(text);
      }

      // Keep command boundaries through batch-wide redaction, even if command
      // output itself contains a line resembling one of our headers.
      const boundary = "\n" + randomBytes(16).toString("hex") + "\n";
      const redactedBatch = redactSecrets(outputs.join(boundary));
      const sections = redactedBatch.text.split(boundary);
      const combined = sections.join("\n");
      const totalRawBytes = Buffer.byteLength(combined, "utf8") + captureByteDelta;
      const executionReceipt = isAnonymousSession(sessionId) ? randomBytes(16).toString("hex") : null;
      const indexed = store.indexContent({
        sessionId,
        worktree: cwd,
        agent: "antigravity",
        kind: "batch",
        label: `batch: ${cmdList.length} commands`,
        content: combined,
        dedup: !isAnonymousSession(sessionId)
      });
      const deduplicated = Boolean(indexed.deduplicated);

      const queryPreview = Boolean(queries && queries.length > 0);
      let previewSections = sections;
      let sectionSeparator = "\n";
      let previewBudget = EXEC_PREVIEW_BYTES;
      if (queryPreview) {
        const searchRes = store.search({
          queries,
          sourceId: indexed.sourceId,
          sessionId,
          limit: 10
        });
        previewSections = searchRes.hits.map((h) => `[ord ${h.ord}] ${h.snippet}`);
        sectionSeparator = "\n\n---\n\n";
        previewBudget = MAX_INLINE_PREVIEW_BYTES;
      }
      const previewParts = previewSections.map(part => executionPreview(part, previewBudget));
      const renderBatch = (_, limit) => {
        if (!queryPreview) return batchPreview(previewParts, limit, sectionSeparator);
        // A prefix or head/tail sample of a search excerpt can remove the
        // very match it was selected for. Page further hits via ctx_search.
        const wholeHits = [];
        let remaining = limit;
        for (const part of previewParts) {
          const bytes = Buffer.byteLength(part) + (wholeHits.length ? sectionSeparator.length : 0);
          if (bytes > remaining) break;
          wholeHits.push(part);
          remaining -= bytes;
        }
        return wholeHits.join(sectionSeparator);
      };
      let returnedContent = renderBatch("", previewBudget);
      const batchTruncated = Buffer.byteLength(previewSections.join(sectionSeparator)) > previewBudget;

      const batchSuffix = `\n\n... [truncated to stay <=8.8 KB inline; use ctx_search(queries: [...], sourceId: "${indexed.sourceId}") to query captured output]`;
      const batchResp = {
        ...(executionReceipt ? { executionReceipt } : {}),
        commandsRun: cmdList.length,
        sourceId: indexed.sourceId,
        deduplicated,
        rawBytes: totalRawBytes,
        returnedBytes: 9999,
        ...(redactedBatch.redactedCount > 0 ? { redactedSecrets: redactedBatch.redactedCount } : {}),
        content: ""
      };
      const cappedBatch = capSerializedJsonField(
        batchResp,
        "content",
        returnedContent,
        batchTruncated ? batchSuffix : "",
        MAX_MCP_JSON_BYTES, renderBatch
      );
      if (cappedBatch.truncatedForJson && !batchTruncated) {
        const reCapped = capSerializedJsonField(
          batchResp,
          "content",
          returnedContent,
          batchSuffix,
          MAX_MCP_JSON_BYTES, renderBatch
        );
        returnedContent = reCapped.keptBody;
      } else {
        returnedContent = cappedBatch.keptBody;
      }

      const returnedBytes = Buffer.byteLength(batchResp.content, "utf8");
      batchResp.returnedBytes = returnedBytes;
      store.recordEvent({
        sessionId,
        worktree: cwd,
        agent: "antigravity",
        kind: "batch",
        tool: "ctx_batch",
        executionReceipt,
        sourceId: indexed.sourceId,
        ok: 1,
        bytes: totalRawBytes,
        body: returnedContent,
        sandboxBytes: totalRawBytes,
        returnedBytes
      });

      return batchResp;
    },

    // 3. ctx_index
    async ctx_index({
      path: filePath = "",
      url = "",
      content = "",
      label = "",
      glob = "",
      maxFiles = DEFAULT_INDEX_DIR_MAX_FILES,
      cwd: argCwd = ""
    } = {}) {
      const ws = resolveWs();
      const expandedFilePath = filePath ? expandArgPath(filePath) : "";
      const needsWorkspaceForRelativeFile = Boolean(expandedFilePath && !path.isAbsolute(expandedFilePath));
      let fileDir = ws.cwd;
      if (!ws.confirmed && !argCwd && path.isAbsolute(expandedFilePath)) {
        try {
          fileDir = fs.statSync(expandedFilePath).isDirectory()
            ? expandedFilePath
            : path.dirname(expandedFilePath);
        } catch {
          fileDir = path.dirname(expandedFilePath);
        }
      }
      const cwd = resolveCallCwd(argCwd, fileDir, {
        requireConfirmedWorkspace: needsWorkspaceForRelativeFile,
        workspaceConfirmed: ws.confirmed
      });
      const sessionId = getSessionId(cwd);
      let rawText = content || "";
      let resolvedLabel = label;
      let sensitiveFileWarning = null;

      let safeUrlForMeta = "";
      if (url) {
        safeUrlForMeta = sanitizeUrlForDisplay(url);
        resolvedLabel = resolvedLabel || safeUrlForMeta;
        rawText = await fetchUrlText(url);
      } else if (expandedFilePath) {
        resolvedLabel = resolvedLabel || filePath;
        const absPath = path.isAbsolute(expandedFilePath)
          ? path.normalize(expandedFilePath)
          : path.resolve(cwd, expandedFilePath);
        let st;
        try {
          st = fs.statSync(absPath);
        } catch {
          throw new Error(`File not found: ${filePath}`);
        }
        if (st.isDirectory()) {
          if (resolvedLabel) {
            resolvedLabel = redactSecrets(resolvedLabel).text;
          }
          const dirScan = collectDirectoryDocuments(absPath, {
            cwd,
            glob,
            maxFiles
          });
          if (dirScan.documents.length === 0) {
            const skipSummary = Object.entries(dirScan.skipped)
              .filter(([, n]) => n > 0)
              .map(([k, n]) => `${k}=${n}`)
              .join(", ");
            throw new Error(
              `No indexable text files found in directory '${filePath}'${glob ? ` matching '${glob}'` : ""}${skipSummary ? ` (skipped: ${skipSummary})` : ""}`
            );
          }

          const executionReceipt = isAnonymousSession(sessionId) ? randomBytes(16).toString("hex") : null;
          const indexed = store.indexDocuments({
            sessionId,
            worktree: cwd,
            agent: "antigravity",
            kind: "directory",
            label: resolvedLabel || path.basename(absPath) || "directory",
            documents: dirScan.documents,
            dedup: !isAnonymousSession(sessionId)
          });

          const deduplicated = Boolean(indexed.deduplicated);
          const skippedNonZero = Object.fromEntries(
            Object.entries(dirScan.skipped).filter(([, n]) => n > 0)
          );
          const returnObj = {
            ...(executionReceipt ? { executionReceipt } : {}),
            sourceId: indexed.sourceId,
            kind: "directory",
            label: indexed.label,
            filesIndexed: indexed.fileCount,
            bytesTotal: indexed.bytesTotal,
            chunkCount: indexed.chunkCount,
            deduplicated,
            ...(glob ? { glob } : {}),
            ...(Object.keys(skippedNonZero).length > 0 ? { skipped: skippedNonZero } : {}),
            ...(dirScan.skipped.sensitive > 0 ? { skippedSensitive: dirScan.skipped.sensitive } : {}),
            ...(dirScan.truncatedByMaxFiles ? { truncatedByMaxFiles: true } : {}),
            ...(dirScan.truncatedByBytes ? { truncatedByBytes: true } : {}),
            ...(dirScan.redactedSecrets > 0 ? { redactedSecrets: dirScan.redactedSecrets } : {}),
            ...(dirScan.sensitiveFileWarning ? { sensitiveFileWarning: dirScan.sensitiveFileWarning } : {}),
            message: deduplicated
              ? `Reused existing directory collection ${indexed.sourceId} (${indexed.fileCount} files, ${formatBytes(indexed.bytesTotal)}, ${indexed.chunkCount} chunks, unchanged content). Query with ctx_search.`
              : `Indexed directory (${indexed.fileCount} files, ${formatBytes(indexed.bytesTotal)}, ${indexed.chunkCount} chunks) into ${indexed.sourceId}. Query with ctx_search.`
          };

          const returnedBytes = Buffer.byteLength(JSON.stringify(returnObj), "utf8");
          store.recordEvent({
            sessionId,
            worktree: cwd,
            agent: "antigravity",
            kind: "index",
            tool: "ctx_index",
            executionReceipt,
            sourceId: indexed.sourceId,
            path: filePath || null,
            ok: 1,
            bytes: deduplicated ? 0 : indexed.bytesTotal,
            body: returnObj.message,
            sandboxBytes: deduplicated ? 0 : indexed.bytesTotal,
            returnedBytes
          });

          return returnObj;
        }
        if (!st.isFile()) {
          throw new Error(`Not a regular file or directory: ${filePath}`);
        }
        if (st.size > MAX_INDEX_FILE_BYTES) {
          throw new Error(
            `File too large to index (${formatBytes(st.size)} exceeds ${formatBytes(MAX_INDEX_FILE_BYTES)} limit): ${filePath}`
          );
        }
        let realAbsPath = absPath;
        try {
          realAbsPath = fs.realpathSync(absPath);
        } catch {
          // ignore
        }
        const sensDirect = detectSensitiveFile(absPath);
        const sensReal = realAbsPath !== absPath ? detectSensitiveFile(realAbsPath) : { sensitive: false, reason: null };
        const sens = sensDirect.sensitive ? sensDirect : sensReal;
        if (sens.sensitive) {
          if (getSensitiveFileGuardMode() === "deny") {
            throw new Error(
              `Blocked indexing sensitive file '${path.basename(absPath)}' (${sens.reason}) because sensitiveFileGuard is set to 'deny'.`
            );
          }
          sensitiveFileWarning = isSecretRedactionEnabled()
            ? `Indexed file '${path.basename(absPath)}' matches sensitive pattern (${sens.reason}); detected credentials were redacted before indexing.`
            : `Indexed file '${path.basename(absPath)}' matches sensitive pattern (${sens.reason}); warning: secret redaction is currently disabled.`;
        }
        rawText = fs.readFileSync(absPath, "utf8");
      }

      if (!rawText) {
        throw new Error("No content, file path, or url provided to index");
      }

      if (resolvedLabel) {
        resolvedLabel = /^https?:\/\//i.test(resolvedLabel)
          ? sanitizeUrlForDisplay(resolvedLabel)
          : redactSecrets(resolvedLabel).text;
      }

      const redacted = redactSecrets(rawText);
      const safeText = redacted.text;
      const executionReceipt = isAnonymousSession(sessionId) ? randomBytes(16).toString("hex") : null;

      const indexed = store.indexContent({
        sessionId,
        worktree: cwd,
        agent: "antigravity",
        kind: url ? "web" : filePath ? "file" : "text",
        label: resolvedLabel || "manual_index",
        content: safeText,
        dedup: !isAnonymousSession(sessionId)
      });

      const deduplicated = Boolean(indexed.deduplicated);
      const returnObj = {
        ...(executionReceipt ? { executionReceipt } : {}),
        sourceId: indexed.sourceId,
        label: indexed.label,
        bytesTotal: indexed.bytesTotal,
        chunkCount: indexed.chunkCount,
        deduplicated,
        ...(redacted.redactedCount > 0 ? { redactedSecrets: redacted.redactedCount } : {}),
        ...(sensitiveFileWarning ? { sensitiveFileWarning } : {}),
        message: deduplicated
          ? `Reused existing indexed source ${indexed.sourceId} (${formatBytes(indexed.bytesTotal)}, ${indexed.chunkCount} chunks, unchanged content). Query with ctx_search.`
          : `Indexed ${formatBytes(indexed.bytesTotal)} into ${indexed.chunkCount} chunks. Query with ctx_search.`
      };

      const returnedBytes = Buffer.byteLength(JSON.stringify(returnObj), "utf8");

      store.recordEvent({
        sessionId,
        worktree: cwd,
        agent: "antigravity",
        kind: "index",
        tool: "ctx_index",
        executionReceipt,
        sourceId: indexed.sourceId,
        path: filePath || safeUrlForMeta || null,
        ok: 1,
        bytes: deduplicated ? 0 : indexed.bytesTotal,
        body: returnObj.message,
        sandboxBytes: deduplicated ? 0 : indexed.bytesTotal,
        returnedBytes
      });

      return returnObj;
    },

    // 4. ctx_search
    async ctx_search({
      queries = [],
      sourceId = null,
      ord = null,
      contextChunks = 0,
      scope = "session",
      limit = 5,
      offset = 0,
      cwd: argCwd = ""
    } = {}) {
      const ws = resolveWs();
      const cwd = resolveCallCwd(argCwd, ws.cwd, {
        requireConfirmedWorkspace: scope === "worktree",
        workspaceConfirmed: ws.confirmed
      });
      const sessionId = scope === "all" || scope === "worktree" ? null : getSessionId(cwd);

      const memCfg = getConfigSnapshot().values;
      const memoryEnabled = memCfg.memoryBank === true;
      const isMemSource = typeof sourceId === "string" && sourceId.startsWith("mem:");
      if (memoryEnabled && cwd && (!sourceId || isMemSource)) {
        try {
          const { syncMemoryBankToFts } = await import("./memory-bank.js");
          syncMemoryBankToFts(store, { workspaceDir: cwd, cfg: memCfg });
        } catch {}
      }

      // Chunk-window drill-down mode: ctx_search({ sourceId, ord, contextChunks? })
      const hasOrd =
        ord !== null && ord !== undefined && (typeof ord !== "string" || ord.trim() !== "");
      if (hasOrd) {
        const cleanSourceId = typeof sourceId === "string" ? sourceId.trim() : "";
        if (!cleanSourceId) {
          throw new Error("Parameter 'sourceId' is required when expanding chunks by 'ord'");
        }
        const parsedOrd = typeof ord === "boolean" ? NaN : Number(ord);
        if (!Number.isInteger(parsedOrd) || parsedOrd < 0) {
          throw new Error("Parameter 'ord' must be a non-negative integer");
        }
        const win = store.getChunkWindow({
          sourceId: cleanSourceId,
          ord: parsedOrd,
          contextChunks,
          sessionId,
          worktree: cwd,
          scope,
          includeMemory: memoryEnabled
        });
        if (!win) {
          return {
            mode: "chunk_window",
            sourceId: cleanSourceId,
            ord: parsedOrd,
            found: false,
            chunkCount: 0,
            returned: 0,
            chunks: []
          };
        }

        // Enforce <= 8.8 KB double-encoded MCP JSON-RPC wire cap while prioritizing target `ord` first
        const MAX_WINDOW_WIRE_BYTES = MAX_MCP_JSON_BYTES - 150;
        const capSuffix = "\n... [capped <=8.8KB]";
        const orderedCandidates = [...win.chunks].sort(
          (a, b) => Math.abs(a.ord - win.ord) - Math.abs(b.ord - win.ord) || a.ord - b.ord
        );
        const kept = [];
        const payload = {
          mode: "chunk_window",
          sourceId: win.sourceId,
          label: win.label,
          kind: win.kind,
          found: true,
          ord: win.ord,
          startOrd: win.startOrd,
          endOrd: win.endOrd,
          chunkCount: win.chunkCount,
          hasPrev: win.hasPrev,
          hasNext: win.hasNext,
          returned: 0,
          chunks: kept
        };
        const measureWindow = () => measureToolResult(payload);
        for (const chunk of orderedCandidates) {
          const entry = {
            ord: chunk.ord,
            title:
              typeof chunk.title === "string" && Buffer.byteLength(chunk.title, "utf8") > 240
                ? `${truncateUtf8(chunk.title, 236)}...`
                : chunk.title,
            body: typeof chunk.body === "string" ? chunk.body : ""
          };
          kept.push(entry);
          payload.returned = kept.length;
          if (measureWindow() <= MAX_WINDOW_WIRE_BYTES) {
            continue;
          }
          // Account for `truncated: true` BEFORE binary-searching remaining wire budget
          payload.truncated = true;
          const origBody = entry.body;
          let lo = 0;
          let hi = Buffer.byteLength(origBody, "utf8");
          let best = null;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const cand = executionPreview(origBody, mid);
            entry.body = `${cand}${capSuffix}`;
            if (measureWindow() <= MAX_WINDOW_WIRE_BYTES) {
              best = cand;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          if (best === null || (origBody.length > 0 && best.length === 0)) {
            kept.pop();
            payload.returned = kept.length;
            break;
          }
          entry.body = `${best}${capSuffix}`;
          break;
        }
        kept.sort((a, b) => a.ord - b.ord);
        payload.returned = kept.length;
        if (kept.length > 0) {
          payload.startOrd = kept[0].ord;
          payload.endOrd = kept[kept.length - 1].ord;
          payload.hasPrev = payload.startOrd > 0;
          payload.hasNext = payload.endOrd < win.chunkCount - 1;
        }
        return payload;
      }

      const normalizedQueries = Array.isArray(queries)
        ? queries.filter((q) => typeof q === "string" && q.trim())
        : typeof queries === "string" && queries.trim()
          ? [queries]
          : [];
      if (normalizedQueries.length === 0) {
        throw new Error("Provide non-empty 'queries' (or 'sourceId' + 'ord' to expand a chunk)");
      }

      const res = store.search({
        queries: normalizedQueries,
        sourceId,
        sessionId,
        worktree: cwd,
        scope,
        limit,
        offset,
        includeMemory: memoryEnabled
      });

      // Enforce <= 8.8 KB total JSON response UTF-8 cap (prevents Antigravity disk spills on large/CJK hits)
      const MAX_SEARCH_JSON_BYTES = 8600;
      const EXPAND_HINT = "Use ctx_search(sourceId, ord, contextChunks) to expand truncated snippets.";
      const rawQueries = Array.isArray(queries) ? queries : typeof queries === "string" ? [queries] : [];
      const echoedQueries = rawQueries.slice(0, 20).map((q) => {
        const s = String(q ?? "");
        return Buffer.byteLength(s, "utf8") > 200 ? `${truncateUtf8(s, 196)}...` : s;
      });
      const boundedHits = [];
      const payload = {
        queries: echoedQueries,
        totalMatches: res.totalMatches,
        returned: 0,
        offset: res.offset,
        hits: boundedHits
      };
      const measurePayload = () => measureToolResult(payload);
      let anyTruncated = false;
      for (let i = 0; i < res.hits.length; i++) {
        const hit = res.hits[i];
        const hitTruncated = Array.isArray(res.truncatedHits)
          ? Boolean(res.truncatedHits[i])
          : Boolean(hit?.truncated);
        const entry = { ...hit };
        if (typeof entry.title === "string" && Buffer.byteLength(entry.title, "utf8") > 240) {
          entry.title = `${truncateUtf8(entry.title, 236)}...`;
        }
        const prevAnyTruncated = anyTruncated;
        if (hitTruncated) {
          anyTruncated = true;
          payload.expandHint = EXPAND_HINT;
        }
        boundedHits.push(entry);
        payload.returned = boundedHits.length;
        // The next page must start at the first undelivered hit. Keep its
        // whole match-centered snippet for that page instead of clipping the match.
        while (boundedHits.length === 1 && echoedQueries.length && measurePayload() > MAX_SEARCH_JSON_BYTES) {
          echoedQueries.pop();
        }
        if (boundedHits.length === 1 && payload.expandHint && measurePayload() > MAX_SEARCH_JSON_BYTES) {
          delete payload.expandHint;
        }
        if (measurePayload() > MAX_SEARCH_JSON_BYTES) {
          boundedHits.pop();
          payload.returned = boundedHits.length;
          anyTruncated = prevAnyTruncated;
          if (!anyTruncated) delete payload.expandHint;
          break;
        }
      }

      return payload;
    },

    // 5. ctx_resume
    async ctx_resume({ seq = null, sessionId: argSessionId = null, cwd: argCwd = "" } = {}) {
      const explicitSid = normalizeSessionId(argSessionId);
      const sessionId = explicitSid || getSessionId(resolveCallCwd(argCwd, resolveWs().cwd));
      if (seq !== null && seq !== undefined) {
        const ev = store.getEventBySeq(seq, sessionId);
        if (!ev) throw new Error(`Event sequence #${seq} not found`);
        const boundedEv = { ...ev };
        if (typeof boundedEv.body === "string") {
          const wrap = { event: boundedEv };
          if (Buffer.byteLength(JSON.stringify(wrap, null, 2), "utf8") > MAX_MCP_JSON_BYTES) {
            capSerializedJsonField(
              boundedEv,
              "body",
              boundedEv.body,
              "\n... [capped <=8.8KB]",
              MAX_MCP_JSON_BYTES - 64
            );
          }
        }
        return { event: boundedEv };
      }

      // Calling ctx_resume signals compaction recovery: clear both shared and direct conversation read/snapshot caches
      try {
        store.invalidateFileReads(sessionId, null);
        const directConvId =
          explicitSid ||
          (typeof getDirectConversationId === "function"
            ? getDirectConversationId()
            : process.env.ANTIGRAVITY_CONVERSATION_ID || null);
        if (directConvId && directConvId !== sessionId) {
          store.invalidateFileReads(directConvId, null);
        }
      } catch {}

      const state = store.getResumeState(sessionId, 5);
      const stats = store.getStats(sessionId);
      const rawCp = state.sessionCheckpoint || store.getSessionCheckpoint(sessionId);
      const checkpoint = cloneCheckpointForBudget(rawCp);

      const isCheckpointEmpty =
        !checkpoint ||
        (checkpoint.modifiedFileCount === 0 && !checkpoint.lastTest && !checkpoint.lastBuild && !checkpoint.updatedAt);

      const resumePayload = {
        sessionId,
        stats: {
          calls: stats.calls,
          savedBytes: formatBytes(stats.keptOutBytes),
          savingsPercent: `${stats.savingsPercent}%`,
          tokensSaved: stats.tokensKeptOut
        },
        sessionCheckpoint: checkpoint,
        recentSources: Array.isArray(state.recentSources) ? [...state.recentSources] : [],
        recentEvents: Array.isArray(state.recentEvents)
          ? state.recentEvents.map((ev) => {
              if (!ev || typeof ev !== "object") return ev;
              const { agent: _a, sandbox_bytes: _sb, returned_bytes: _rb, ...slim } = ev;
              return slim;
            })
          : []
      };

      // Enrich ctx_resume with verified conversation user constraints & open task.md items (fail-open, lazy import)
      const confirmedConvCandidate = String(
        explicitSid ||
          (typeof getDirectConversationId === "function" ? getDirectConversationId() : "") ||
          process.env.ANTIGRAVITY_CONVERSATION_ID ||
          ""
      ).trim();
      if (
        confirmedConvCandidate &&
        !RESERVED_SESSION_SENTINELS.has(confirmedConvCandidate.toLowerCase()) &&
        confirmedConvCandidate.length <= 128 &&
        confirmedConvCandidate !== "." &&
        confirmedConvCandidate !== ".." &&
        !confirmedConvCandidate.includes("..") &&
        /^[A-Za-z0-9._-]+$/.test(confirmedConvCandidate)
      ) {
        try {
          const { extractSessionRecoveryAnchors } = await import("./handoff.js");
          const anchors = extractSessionRecoveryAnchors(confirmedConvCandidate, {
            brainRoots: Array.isArray(recoveryBrainRoots) ? recoveryBrainRoots : [],
            includeDefaultRoots: includeDefaultBrainRoots !== false
          });
          if (Array.isArray(anchors?.userConstraints) && anchors.userConstraints.length > 0) {
            resumePayload.userConstraints = [...anchors.userConstraints];
          }
          if (Array.isArray(anchors?.openTasks) && anchors.openTasks.length > 0) {
            resumePayload.openTasks = [...anchors.openTasks];
          }
        } catch {}
      }

      if (
        isAnonymousSession(sessionId) &&
        isCheckpointEmpty &&
        typeof store.hasNonDefaultCheckpoints === "function" &&
        store.hasNonDefaultCheckpoints()
      ) {
        resumePayload.hint =
          "No host conversation ID was provided. Pass sessionId: '<your Conversation ID>' to recover this conversation's PostToolUse checkpoint and stats.";
      }

      // Strictly guarantee <= 8.8 KB actual JSON-RPC wire envelope AND <= 8500 B pretty JSON cap
      const MAX_RESUME_JSON_BYTES = 8500;
      const measureResumeWireBytes = (obj) =>
        Buffer.byteLength(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "0".repeat(80),
            result: { content: [{ type: "text", text: JSON.stringify(obj) }], isError: false }
          }) + "\n",
          "utf8"
        );
      const overBudget = () =>
        measureResumeWireBytes(resumePayload) > MAX_TOOL_CALL_WIRE_BYTES ||
        Buffer.byteLength(JSON.stringify(resumePayload, null, 2), "utf8") > MAX_RESUME_JSON_BYTES;

      // Stage 1: Trim/drop low-priority recentEvents, then recentSources
      while (overBudget() && resumePayload.recentEvents.length > 0) {
        resumePayload.recentEvents.pop();
      }
      while (overBudget() && resumePayload.recentSources.length > 0) {
        resumePayload.recentSources.pop();
      }

      // Stage 2: Trim trailing openTasks while preserving the first open task when possible
      if (overBudget() && Array.isArray(resumePayload.openTasks)) {
        while (overBudget() && resumePayload.openTasks.length > 1) {
          resumePayload.openTasks.pop();
        }
      }

      // Stage 3: Priority-ordered checkpoint compaction (preserves modifiedFiles + status/unresolvedCount)
      if (overBudget() && resumePayload.sessionCheckpoint) {
        compactSessionCheckpointForBudget(resumePayload.sessionCheckpoint, overBudget);
      }
      if (overBudget() && "hint" in resumePayload) {
        delete resumePayload.hint;
      }

      // Stage 4: Last-resort drops: remaining openTasks first, userConstraints very last
      if (overBudget() && Array.isArray(resumePayload.openTasks)) {
        delete resumePayload.openTasks;
      }
      if (overBudget() && Array.isArray(resumePayload.userConstraints)) {
        while (overBudget() && resumePayload.userConstraints.length > 0) {
          resumePayload.userConstraints.pop();
        }
        if (resumePayload.userConstraints.length === 0) {
          delete resumePayload.userConstraints;
        }
      }

      return resumePayload;
    },

    // 6. ctx_stats
    async ctx_stats({ reset = false, sessionId: argSessionId = null, cwd: argCwd = "" } = {}) {
      const explicitSid = normalizeSessionId(argSessionId);
      const sessionId = explicitSid || getSessionId(resolveCallCwd(argCwd, resolveWs().cwd));
      if (reset) {
        store.purge({ scope: "session", sessionId });
      }

      const s = { ...store.getStats(sessionId), ...await idleWakeupDiagnostics(store, sessionId) };
      const ghost = store.getGhostStats(sessionId);
      const featureRoi = store.getFeatureRoi(sessionId);
      const bd = s.breakdown || {};
      const reportLines = [
        "────────────────────────────────────────────────────────────────────────────────",
        ` agy-kvguard context stats [session: ${sessionId}]`,
        "────────────────────────────────────────────────────────────────────────────────",
        `  Total Operations:      ${s.calls} (exec:${bd.executions || 0}, idx:${bd.indexes || 0}, fast:${bd.fastTools || 0}, cli-filter:${bd.cliFilters || 0}, dedup:${bd.dedups || 0}, blocked:${bd.interceptions || 0})`,
        `  Raw Data Handled:      ${formatBytes(s.totalRawBytes)}`,
        `  Data Fed into LLM:     ${formatBytes(s.totalReturnedBytes)}`,
        `  Tokens Kept Out:       ~${s.tokensKeptOut.toLocaleString()} tokens (${formatBytes(s.keptOutBytes)})`,
        `  Reduction Rate:        ${s.savingsPercent}% saved`
      ];
      if (ghost.totalBlocked > 0) {
        reportLines.push(
          `  Ghost Efficiency:      ${Math.round(ghost.evictionEfficiency * 100)}% (ghost recalls: ${ghost.ghostRecalls}/${ghost.totalBlocked})`
        );
      }
      reportLines.push(
        "",
        `  Without agy-kvguard       ${renderBar(1.0)}  ${formatBytes(s.totalRawBytes)}`,
        `  With agy-kvguard          ${renderBar(s.totalRawBytes > 0 ? s.totalReturnedBytes / s.totalRawBytes : 0)}  ${formatBytes(s.totalReturnedBytes)}`,
        "────────────────────────────────────────────────────────────────────────────────"
      );
      const report = reportLines.join("\n");

      return {
        stats: s,
        ghost,
        featureRoi,
        report
      };
    },

    // 7. ctx_doctor
    async ctx_doctor({ cwd: argCwd = "" } = {}) {
      const ws = resolveWs();
      const cwd = resolveCallCwd(argCwd, ws.cwd);
      const doc = store.doctor();
      const cfgSnap = getConfigSnapshot();
      let projectFilters = { exists: false, error: null, loadedCount: 0, rejectedCount: 0, rejected: [] };
      try {
        const { inspectProjectFilterRules } = await import("../../hooks/filter-rules.mjs");
        const diag = inspectProjectFilterRules(cwd);
        projectFilters = {
          path: diag.path,
          exists: diag.exists,
          error: diag.error,
          loadedCount: diag.loadedCount,
          rejectedCount: diag.rejectedCount,
          rejected: diag.rejected
        };
      } catch {}
      const sessionId = getSessionId(cwd, { optional: true });
      const cutoffInfo = store.getCutoffInfo(sessionId);
      let safetyReport = null;
      let formatSafetyCompactFn = null;
      let safetyMonitor = { status: "not_detected", severity: "none" };
      try {
        const safetyMod = await import("./safety-monitor-audit.js");
        formatSafetyCompactFn = safetyMod.formatSafetyAuditCompactForDoctor;
        const tmpRoot = path.resolve(os.tmpdir()).toLowerCase();
        const dbPathNorm = typeof store?.dbPath === "string" && store.dbPath ? path.resolve(store.dbPath).toLowerCase() : "";
        const isEphemeralTestStore = Boolean(dbPathNorm && dbPathNorm.startsWith(tmpRoot));
        const hasExplicitSafetyPaths =
          Array.isArray(cfgSnap.values.safetyLogPaths) && cfgSnap.values.safetyLogPaths.length > 0;
        const hasExplicitStatePath = Boolean(cfgSnap.values.safetyStatePath);
        safetyReport = safetyMod.auditSafetyMonitor({
          persistState: hasExplicitStatePath || !isEphemeralTestStore,
          disableDefaultDiscovery: isEphemeralTestStore && !hasExplicitSafetyPaths && !process.env.AGY_KVGUARD_SAFETY_LOG_PATHS
        });
        safetyMonitor = safetyMod.formatSafetyAuditCompactForDoctor(safetyReport);
      } catch {}
      let memoryBank = {
        enabled: Boolean(cfgSnap.values.memoryBank),
        autoDistill: cfgSnap.values.memoryAutoDistill !== false,
        dir: cfgSnap.values.memoryDir || null,
        exists: false,
        topicCount: 0,
        indexedSources: 0
      };
      try {
        const memMod = await import("./memory-bank.js");
        if (typeof memMod.inspectMemoryBankStatus === "function") {
          memoryBank = memMod.inspectMemoryBankStatus(store, { workspaceDir: cwd, cfg: cfgSnap.values });
        }
      } catch {}
      let remoteNotify = {
        enabled: Boolean(cfgSnap.values.remoteNotifyEnabled),
        channel: cfgSnap.values.remoteNotifyChannel || "webhook",
        configured: false,
        source: cfgSnap.sources.remoteNotifyEnabled || "default"
      };
      try {
        const rnMod = await import("./remote-notify.js");
        if (typeof rnMod.resolveRemoteNotifyConfig === "function" && typeof rnMod.maskRemoteNotifyConfigForUi === "function") {
          const masked = rnMod.maskRemoteNotifyConfigForUi(rnMod.resolveRemoteNotifyConfig(store, { cfgSnapshot: cfgSnap }));
          remoteNotify = {
            enabled: masked.enabled,
            channel: masked.channel,
            configured: masked.configured,
            source: masked.source
          };
        }
      } catch {}
      const MASKED_DOCTOR_OVERRIDE_KEYS = new Set(["remoteNotifyToken", "remoteNotifyUrl", "remoteNotifyTarget"]);
      const out = {
        doctor: doc,
        ...await idleWakeupDiagnostics(store, sessionId),
        features: {
          cliFilterEnabled: store.isCliFilterEnabled(sessionId),
          readDedupEnabled: store.isReadDedupEnabled(sessionId),
          diffReadEnabled: cfgSnap.values.diffRead,
          headingAwareMarkdownChunking: true,
          secretRedactionEnabled: isSecretRedactionEnabled(),
          sensitiveFileGuardMode: getSensitiveFileGuardMode(),
          readGuardMode: cfgSnap.values.readGuardMode,
          safetyAuditEnabled: cfgSnap.values.safetyAudit !== false,
          thinkingBurnAlertEnabled: Boolean(cfgSnap.values.cacheWatch && cfgSnap.values.thinkingBurnAlert),
          memoryBankEnabled: Boolean(cfgSnap.values.memoryBank),
          remoteNotifyEnabled: Boolean(remoteNotify.enabled)
        },
        memoryBank,
        remoteNotify,
        readGuard: {
          mode: cfgSnap.values.readGuardMode,
          modeSource: cfgSnap.sources.readGuardMode,
          sourceCutoffBytes: cutoffInfo.cutoffBytes,
          sourceCutoffSource: cutoffInfo.source,
          noiseMaxReadBytes: cfgSnap.values.noiseMaxReadBytes,
          reviewMaxReadBytes: cfgSnap.values.reviewMaxReadBytes,
          shellDumpMaxBytes: cfgSnap.values.shellDumpMaxBytes,
          exemptPathsCount: Array.isArray(cfgSnap.values.exemptPaths) ? cfgSnap.values.exemptPaths.length : 0,
          exemptExtensionsCount: Array.isArray(cfgSnap.values.exemptExtensions) ? cfgSnap.values.exemptExtensions.length : 0
        },
        readDedup: {
          enabled: store.isReadDedupEnabled(sessionId),
          minBytes: cfgSnap.values.readDedupMinBytes,
          maxSteps: cfgSnap.values.readDedupMaxSteps,
          maxTurns: cfgSnap.values.readDedupMaxTurns,
          maxDeltaTokens: cfgSnap.values.readDedupMaxDeltaTokens
        },
        thinkingBurn: {
          enabled: Boolean(cfgSnap.values.cacheWatch && cfgSnap.values.thinkingBurnAlert),
          flag: cfgSnap.values.thinkingBurnAlert,
          minTokens: cfgSnap.values.thinkingBurnMinTokens,
          minCostSharePct: cfgSnap.values.thinkingBurnMinCostSharePct
        },
        safetyMonitor,
        config: {
          path: cfgSnap.configPath,
          loaded: cfgSnap.fileExists && !cfgSnap.configError,
          error: cfgSnap.configError,
          overrides: Object.fromEntries(
            Object.entries(cfgSnap.sources)
              .filter(([, src]) => src !== "default")
              .map(([k, src]) => [
                k,
                {
                  value: MASKED_DOCTOR_OVERRIDE_KEYS.has(k) && cfgSnap.values[k] ? "[REDACTED]" : cfgSnap.values[k],
                  source: src
                }
              ])
          )
        },
        projectFilters,
        runtimes: {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          eventLoop: getCompactEventLoopSnapshot()
        }
      };

      // Hard invariant: keep serialized ctx_doctor JSON (even with MCP envelope) strictly <= 8.8 KB
      const maxDoctorBytes = Math.min(MAX_MCP_JSON_BYTES, 8400);
      if (Buffer.byteLength(JSON.stringify(out, null, 2), "utf8") > maxDoctorBytes) {
        const trimmedRejected = Array.isArray(out.projectFilters.rejected)
          ? out.projectFilters.rejected.slice()
          : [];
        while (
          trimmedRejected.length > 0 &&
          Buffer.byteLength(
            JSON.stringify({ ...out, projectFilters: { ...out.projectFilters, rejected: trimmedRejected, rejectedTruncated: true } }, null, 2),
            "utf8"
          ) > maxDoctorBytes
        ) {
          trimmedRejected.pop();
        }
        out.projectFilters = {
          ...out.projectFilters,
          rejected: trimmedRejected,
          rejectedTruncated: true
        };
      }
      if (Buffer.byteLength(JSON.stringify(out, null, 2), "utf8") > maxDoctorBytes && safetyReport && formatSafetyCompactFn) {
        out.safetyMonitor = formatSafetyCompactFn(safetyReport, { minimal: true });
      }
      if (Buffer.byteLength(JSON.stringify(out, null, 2), "utf8") > maxDoctorBytes && out.memoryBank?.dir) {
        out.memoryBank = { ...out.memoryBank, dir: truncateUtf8(String(out.memoryBank.dir), 64) };
      }
      return out;
    },

    // 8. ctx_purge
    async ctx_purge({
      scope = "session",
      olderThanDays = 14,
      vacuum = false,
      sessionId: argSessionId = null,
      cwd: argCwd = ""
    } = {}) {
      const explicitSid = normalizeSessionId(argSessionId);
      const ws = resolveWs();
      const cwd = resolveCallCwd(argCwd, ws.cwd, {
        requireConfirmedWorkspace: scope === "worktree",
        workspaceConfirmed: ws.confirmed
      });
      const sessionId = scope === "session" || scope === "conversation" ? explicitSid || getSessionId(cwd) : null;
      return store.purge({ scope, sessionId, worktree: cwd, olderThanDays, vacuum });
    }
  };
}
