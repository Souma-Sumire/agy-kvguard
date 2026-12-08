/**
 * Zero-dependency, linear-time `.antigravityignore` loader and matcher.
 * Supports a safe `.gitignore`-compatible subset (comments, escaped `#`/`!`/spaces,
 * trailing `/` directory-only rules, root-anchored `/` rules, `*`/`**`/`?` globs,
 * and `!` negation rules) with bounded 64 KiB file size and zero RegExp backtracking.
 */
import fs from "node:fs";
import path from "node:path";

export const ANTIGRAVITY_IGNORE_FILENAME = ".antigravityignore";
export const MAX_ANTIGRAVITY_IGNORE_BYTES = 64 * 1024;
const MAX_IGNORE_CACHE_ENTRIES = 32;

const NOOP_IGNORE = Object.freeze({
  hasRules: false,
  ignoreFilePath: null,
  fingerprint: "",
  isIgnored: () => false
});

const ignoreCache = new Map();

/**
 * Strip unescaped trailing spaces/tabs per `.gitignore` specification.
 */
function trimUnescapedTrailingSpace(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) {
    let backslashes = 0;
    for (let k = end - 2; k >= 0 && line[k] === "\\"; k--) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) {
      break;
    }
    end -= 1;
  }
  return line.slice(0, end);
}

/**
 * Unescape `\` sequences in a single `.gitignore`-style rule line.
 */
function unescapeRuleChars(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      out += raw[i + 1];
      i += 1;
    } else {
      out += raw[i];
    }
  }
  return out;
}

/**
 * Linear-time single-segment glob matcher (`*` and `?`, no `/` crossing).
 * Guaranteed O(|P| * |T|) worst-case with zero regex compilation.
 */
export function matchGlobSegment(patternSeg, textSeg) {
  if (patternSeg === "*") return true;
  let p = 0;
  let t = 0;
  let starIdx = -1;
  let matchIdx = 0;
  const pLen = patternSeg.length;
  const tLen = textSeg.length;

  while (t < tLen) {
    if (p < pLen && (patternSeg[p] === "?" || patternSeg[p] === textSeg[t])) {
      p += 1;
      t += 1;
    } else if (p < pLen && patternSeg[p] === "*") {
      starIdx = p;
      matchIdx = t;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      t = matchIdx;
    } else {
      return false;
    }
  }

  while (p < pLen && patternSeg[p] === "*") {
    p += 1;
  }
  return p === pLen;
}

/**
 * Linear DP multi-segment matcher supporting `**` whole-segment wildcards.
 */
function matchAnchoredSegments(patSegs, pathSegs) {
  const m = pathSegs.length;
  let dp = new Uint8Array(m + 1);
  dp[0] = 1;

  for (let i = 0; i < patSegs.length; i++) {
    const pSeg = patSegs[i];
    if (pSeg === "**") {
      for (let j = 1; j <= m; j++) {
        if (dp[j - 1]) dp[j] = 1;
      }
    } else {
      const nextDp = new Uint8Array(m + 1);
      for (let j = 1; j <= m; j++) {
        if (dp[j - 1] && matchGlobSegment(pSeg, pathSegs[j - 1])) {
          nextDp[j] = 1;
        }
      }
      dp = nextDp;
    }
  }

  return dp[m] === 1;
}

const MAX_GLOB_BRACE_VARIANTS = 32;

function expandBoundedGlobBraces(rawPattern) {
  const variants = [rawPattern];
  for (let pass = 0; pass < 4; pass++) {
    let expandedAny = false;
    const next = [];
    for (const pat of variants) {
      let openIdx = -1;
      let closeIdx = -1;
      let searchFrom = 0;
      while (searchFrom < pat.length) {
        const oi = pat.indexOf("{", searchFrom);
        if (oi === -1) break;
        const ci = pat.indexOf("}", oi + 1);
        if (ci === -1) break;
        const cand = pat.slice(oi + 1, ci);
        if (!cand.includes("{") && cand.includes(",")) {
          openIdx = oi;
          closeIdx = ci;
          break;
        }
        searchFrom = oi + 1;
      }
      if (openIdx === -1 || closeIdx === -1) {
        next.push(pat);
        continue;
      }
      const inner = pat.slice(openIdx + 1, closeIdx);
      const alts = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (alts.length === 0) {
        next.push(pat);
        continue;
      }
      const prefix = pat.slice(0, openIdx);
      const suffix = pat.slice(closeIdx + 1);
      expandedAny = true;
      for (const alt of alts) {
        if (next.length >= MAX_GLOB_BRACE_VARIANTS) break;
        next.push(`${prefix}${alt}${suffix}`);
      }
      if (next.length >= MAX_GLOB_BRACE_VARIANTS) break;
    }
    variants.length = 0;
    variants.push(...next);
    if (!expandedAny || variants.length >= MAX_GLOB_BRACE_VARIANTS) break;
  }
  return variants;
}

/**
 * Linear-time, ReDoS-free inclusion glob matcher for relative POSIX paths.
 * Supports `*`, `**`, `?`, and bounded `{a,b}` brace groups.
 * Patterns without `/` match the file basename at any depth (e.g. `*.md`).
 */
export function matchPathGlob(
  pattern,
  relPath,
  { caseInsensitive = process.platform === "win32" } = {}
) {
  if (typeof pattern !== "string") return true;
  const trimmed = pattern.trim();
  if (!trimmed) return true;
  if (typeof relPath !== "string" || !relPath) return false;

  const normPath = relPath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!normPath) return false;
  const pathSegs = normPath
    .split("/")
    .filter((s) => s && s !== ".")
    .map((s) => (caseInsensitive ? s.toLowerCase() : s));
  if (pathSegs.length === 0) return false;
  const baseName = pathSegs[pathSegs.length - 1];

  const normPattern = trimmed.replace(/\\/g, "/");
  const variants = expandBoundedGlobBraces(normPattern);
  for (const variant of variants) {
    let v = variant.trim().replace(/^(?:\.\/)+/, "");
    if (!v) continue;
    const anchored = v.includes("/");
    v = v.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!v) continue;
    if (!anchored) {
      const seg = caseInsensitive ? v.toLowerCase() : v;
      if (seg === "**" || matchGlobSegment(seg, baseName)) return true;
      continue;
    }
    const rawSegs = v.split("/").filter(Boolean);
    const patSegs = [];
    for (const seg of rawSegs) {
      const normSeg = seg === "**" ? "**" : caseInsensitive ? seg.toLowerCase() : seg;
      if (normSeg === "**" && patSegs[patSegs.length - 1] === "**") continue;
      patSegs.push(normSeg);
    }
    if (patSegs.length > 0 && matchAnchoredSegments(patSegs, pathSegs)) {
      return true;
    }
  }
  return false;
}

function parseRuleLine(rawLine, caseInsensitive) {
  const trimmed = trimUnescapedTrailingSpace(rawLine);
  if (!trimmed) return null;
  if (trimmed[0] === "#") return null;

  let body = trimmed;
  let negated = false;
  if (body[0] === "!") {
    negated = true;
    body = body.slice(1);
  }
  if (!body) return null;

  let dirOnly = false;
  while (body.length > 1 && body.endsWith("/")) {
    let backslashes = 0;
    for (let k = body.length - 2; k >= 0 && body[k] === "\\"; k--) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) break;
    dirOnly = true;
    body = body.slice(0, -1);
  }
  if (body === "/") return null;

  const hasLeadingOrInternalSlash = body.includes("/");
  if (body.startsWith("/")) {
    body = body.replace(/^\/+/, "");
  }
  if (!body) return null;

  const rawSegments = body
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg) => {
      if (seg === "**") return "**";
      const unescaped = unescapeRuleChars(seg);
      return caseInsensitive ? unescaped.toLowerCase() : unescaped;
    });

  if (rawSegments.length === 0) return null;

  const collapsedSegments = [];
  for (const seg of rawSegments) {
    if (seg === "**" && collapsedSegments[collapsedSegments.length - 1] === "**") {
      continue;
    }
    collapsedSegments.push(seg);
  }

  return {
    negated,
    dirOnly,
    anchored: hasLeadingOrInternalSlash,
    segments: collapsedSegments
  };
}

function ruleMatchesCandidate(rule, candidateSegs, candidateIsDir) {
  if (rule.dirOnly && !candidateIsDir) return false;
  if (!rule.anchored && rule.segments.length === 1) {
    const single = rule.segments[0];
    if (single === "**") return true;
    return matchGlobSegment(single, candidateSegs[candidateSegs.length - 1]);
  }
  return matchAnchoredSegments(rule.segments, candidateSegs);
}

/**
 * Parse `.antigravityignore` text into an immutable matcher object.
 */
export function parseAntigravityIgnoreContent(
  rawContent,
  {
    caseInsensitive = process.platform === "win32",
    ignoreFilePath = null,
    fingerprint = ""
  } = {}
) {
  if (typeof rawContent !== "string" || !rawContent) {
    return NOOP_IGNORE;
  }
  const normalizedText = rawContent.charCodeAt(0) === 0xfeff ? rawContent.slice(1) : rawContent;
  const lines = normalizedText.split(/\r\n?|\n/);
  const rules = [];
  for (const line of lines) {
    const parsed = parseRuleLine(line, caseInsensitive);
    if (parsed) rules.push(parsed);
  }
  if (rules.length === 0) {
    return NOOP_IGNORE;
  }

  const isIgnored = (relPath, isDir = false) => {
    if (typeof relPath !== "string" || !relPath) return false;
    let posix = relPath.replace(/\\/g, "/");
    let effectiveIsDir = Boolean(isDir);
    if (posix.endsWith("/")) {
      effectiveIsDir = true;
    }
    posix = posix.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!posix || posix === ".") return false;

    const rawSegs = posix.split("/");
    const segs = [];
    for (const seg of rawSegs) {
      if (!seg || seg === ".") continue;
      if (seg === "..") return false;
      segs.push(caseInsensitive ? seg.toLowerCase() : seg);
    }
    if (segs.length === 0) return false;

    // Evaluate ancestor directories top-down first (an excluded parent directory blocks all descendants),
    // then evaluate the candidate path itself.
    for (let depth = 1; depth <= segs.length; depth++) {
      const isTarget = depth === segs.length;
      const sliceIsDir = isTarget ? effectiveIsDir : true;
      const prefixSegs = isTarget ? segs : segs.slice(0, depth);
      let matchedIgnored = false;
      for (let r = 0; r < rules.length; r++) {
        const rule = rules[r];
        if (ruleMatchesCandidate(rule, prefixSegs, sliceIsDir)) {
          matchedIgnored = !rule.negated;
        }
      }
      if (matchedIgnored) {
        return true;
      }
    }
    return false;
  };

  return Object.freeze({
    hasRules: true,
    ignoreFilePath,
    fingerprint,
    isIgnored
  });
}

/**
 * Fast O(1) `statSync` fingerprint for `<workspaceDir>/.antigravityignore`.
 * Returns `""` when missing, unreadable, empty, or over 64 KiB.
 */
export function getAntigravityIgnoreFingerprint(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") return "";
  try {
    const ignorePath = path.join(path.resolve(workspaceDir), ANTIGRAVITY_IGNORE_FILENAME);
    const stat = fs.statSync(ignorePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ANTIGRAVITY_IGNORE_BYTES) {
      return "";
    }
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "";
  }
}

/**
 * Load and cache `<workspaceDir>/.antigravityignore` (fail-open on missing or > 64 KiB).
 */
export function loadAntigravityIgnore(workspaceDir) {
  if (!workspaceDir || typeof workspaceDir !== "string") return NOOP_IGNORE;
  let ignorePath;
  try {
    ignorePath = path.join(path.resolve(workspaceDir), ANTIGRAVITY_IGNORE_FILENAME);
  } catch {
    return NOOP_IGNORE;
  }

  let stat;
  try {
    stat = fs.statSync(ignorePath);
  } catch {
    ignoreCache.delete(ignorePath);
    return NOOP_IGNORE;
  }

  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ANTIGRAVITY_IGNORE_BYTES) {
    ignoreCache.delete(ignorePath);
    return NOOP_IGNORE;
  }

  const cached = ignoreCache.get(ignorePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    ignoreCache.delete(ignorePath);
    ignoreCache.set(ignorePath, cached);
    return cached.matcher;
  }

  let rawContent;
  try {
    rawContent = fs.readFileSync(ignorePath, "utf8");
  } catch {
    ignoreCache.delete(ignorePath);
    return NOOP_IGNORE;
  }

  const fingerprint = `${stat.mtimeMs}:${stat.size}`;
  const matcher = parseAntigravityIgnoreContent(rawContent, {
    caseInsensitive: process.platform === "win32",
    ignoreFilePath: ignorePath,
    fingerprint
  });

  if (ignoreCache.size >= MAX_IGNORE_CACHE_ENTRIES) {
    const oldestKey = ignoreCache.keys().next().value;
    if (oldestKey !== undefined) ignoreCache.delete(oldestKey);
  }
  ignoreCache.set(ignorePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    matcher
  });
  return matcher;
}

/**
 * Convenience helper: check whether `candidatePath` (absolute or workspace-relative)
 * lies inside `workspaceDir` and is matched by `ignoreInfo`.
 */
export function isWorkspacePathIgnored(ignoreInfo, workspaceDir, candidatePath, isDir = false) {
  if (!ignoreInfo?.hasRules || !workspaceDir || !candidatePath) return false;
  try {
    const rootAbs = path.resolve(workspaceDir);
    const targetAbs = path.resolve(rootAbs, candidatePath);
    const rel = path.relative(rootAbs, targetAbs);
    if (!rel || rel === "." || rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel)) {
      return false;
    }
    return ignoreInfo.isIgnored(rel, isDir);
  } catch {
    return false;
  }
}
