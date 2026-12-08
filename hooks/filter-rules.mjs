/**
 * High-speed O(1) command-head dispatched CLI output filter rules.
 */
import fs from "node:fs";
import path from "node:path";
import { truncateUtf8Safe } from "../context/lib/stable-json.js";
import { isSafeRegex } from "../context/lib/regex-safety.js";
import {
  compactFailureWithErrorAnchors,
  isFailureAnchorLine,
  truncateTailUtf8Safe
} from "../context/lib/failure-anchors.js";

export {
  truncateUtf8Safe,
  isSafeRegex,
  compactFailureWithErrorAnchors,
  isFailureAnchorLine,
  truncateTailUtf8Safe
};

export const MAX_FILTERED_OUTPUT_BYTES = 7900;

let _jsonCrusherPromise = null;
async function getJsonCrusher() {
  if (!_jsonCrusherPromise) {
    _jsonCrusherPromise = import("../context/lib/json-crusher.js").catch(() => null);
  }
  return _jsonCrusherPromise;
}

const ANSI_RE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const PASS_NOISE_RE = /^(?:ok\s+\d+|✓|✔|PASS\b|passed\b|\s*\.\s*$|\s*Compiling\s|\s*Downloading\s|\s*Checking\s)/i;
const UNSAFE_SHELL_RE = /(?:`|\$\(|<\(|>\(|[|]{1}(?!\|)|[<>]|&\s*$)/;
const TAP_DIRECTIVE_RE = /^(?:ok|not ok)\s+\d+.*#\s*(?:SKIP|TODO)\b/i;

export function stripAnsiAndProgress(text) {
  if (typeof text !== "string" || !text) return "";
  return text.replace(ANSI_RE, "").replace(/\r(?!\n)/g, "\n");
}

export function isTapDirectiveResultLine(line) {
  return typeof line === "string" && TAP_DIRECTIVE_RE.test(line.trim());
}

export function stripTapDirectiveBlocks(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .split(/\r?\n/)
    .filter((l) => !TAP_DIRECTIVE_RE.test(l.trim()))
    .join("\n");
}

export function isPassingNoiseLine(line) {
  return typeof line === "string" && PASS_NOISE_RE.test(line.trim());
}

export function truncateHeadTailUtf8Safe(text, maxBytes = MAX_FILTERED_OUTPUT_BYTES) {
  if (typeof text !== "string") return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const headBudget = Math.floor(maxBytes * 0.42);
  const tailBudget = Math.max(256, maxBytes - headBudget - 64);
  const head = truncateUtf8Safe(text, headBudget);
  const tail = truncateTailUtf8Safe(text, tailBudget);
  return `${head}\n... [truncated ${Buffer.byteLength(text, "utf8") - maxBytes} bytes] ...\n${tail}`;
}

export function collapseRepetitiveLogTemplates(text, maxLines = 120) {
  if (typeof text !== "string" || !text) return "";
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  const counts = new Map();
  const out = [];
  for (const line of lines) {
    const key = line.replace(/\b\d+\b/g, "#").replace(/[0-9a-f]{8,}/gi, "<hex>").slice(0, 120);
    const n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    if (n <= 3 || isFailureAnchorLine(line)) {
      out.push(line);
    } else if (n === 4) {
      out.push(`  ... (repeated similar lines suppressed)`);
    }
    if (out.length >= maxLines * 2) break;
  }
  return out.join("\n");
}

export function extractFailureExcerpt(text, maxBytes = MAX_FILTERED_OUTPUT_BYTES) {
  if (typeof text !== "string" || !text) return "";
  return compactFailureWithErrorAnchors(stripAnsiAndProgress(text), maxBytes);
}

export function compactPassingTestOutput(text, maxBytes = MAX_FILTERED_OUTPUT_BYTES) {
  const clean = stripAnsiAndProgress(text);
  const lines = clean.split(/\r?\n/).filter((l) => l.trim() && !isPassingNoiseLine(l));
  const summary = lines.slice(-40).join("\n");
  return truncateHeadTailUtf8Safe(summary || clean.slice(-1000), maxBytes);
}

export function compactPassingBuildOutput(text, maxBytes = MAX_FILTERED_OUTPUT_BYTES) {
  const clean = stripAnsiAndProgress(text);
  const lines = clean.split(/\r?\n/).filter((l) => l.trim() && !isPassingNoiseLine(l));
  return truncateHeadTailUtf8Safe(lines.slice(-50).join("\n") || clean.slice(-1000), maxBytes);
}

export function hasUnsafeShellSyntax(cmd) {
  if (typeof cmd !== "string") return true;
  return UNSAFE_SHELL_RE.test(cmd);
}

export function resolveCdTargetCwd(cmd, baseCwd = process.cwd()) {
  const m = /^\s*cd\s+(?:\/d\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)\s*(.+)$/i.exec(String(cmd || ""));
  if (!m) return null;
  const target = m[1] || m[2] || m[3];
  return { cwd: path.resolve(baseCwd, target), rest: m[4].trim() };
}

export function unwrapSafeCompoundCommand(cmd) {
  const s = String(cmd || "").trim();
  const cd = resolveCdTargetCwd(s);
  return cd ? { cwd: cd.cwd, command: cd.rest } : { cwd: null, command: s };
}

export function parseGitSubcommand(cmd) {
  const m = /^\s*git\s+(?:-[Cc]\s+\S+\s+)*([a-z-]+)\b/i.exec(String(cmd || ""));
  return m ? m[1].toLowerCase() : "";
}

export function parsePkgManagerCommand(cmd) {
  const m = /^\s*(npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z0-9:_-]+)\b/i.exec(String(cmd || ""));
  return m ? { manager: m[1].toLowerCase(), subcommand: m[2].toLowerCase() } : null;
}

export function tryParseSimpleCommand(cmd) {
  const s = String(cmd || "").trim();
  if (!s || hasUnsafeShellSyntax(s) || /[;&|]/.test(s)) return null;
  const tokens = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  if (!tokens.length) return null;
  return { file: tokens[0], args: tokens.slice(1) };
}

export function resolveWindowsSystemExecutable(name) {
  if (process.platform !== "win32" || !name) return null;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const exe = name.endsWith(".exe") ? name : `${name}.exe`;
  const full = path.join(sysRoot, "System32", exe);
  try {
    return fs.existsSync(full) ? full : null;
  } catch {
    return null;
  }
}

export function resolveWindowsExeOnPath(name) {
  if (process.platform !== "win32" || !name) return null;
  const exts = [".exe", ".cmd", ".bat"];
  const dirs = String(process.env.PATH || "").split(";").filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const cand = path.join(dir, name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`);
      try {
        if (fs.existsSync(cand)) return cand;
      } catch {}
    }
  }
  return null;
}

// Built-in rule definitions + O(1) head-command dispatch table
export const FILTER_RULES = [
  { id: "git-log", heads: ["git"], match: /^git\s+(?:-[Cc]\s+\S+\s+)*(?:log|diff|show|status|blame)\b/i, kind: "git" },
  { id: "pkg-test", heads: ["npm", "pnpm", "yarn", "bun"], match: /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|vitest|jest|check|lint|build|typecheck|install|ci)\b/i, kind: "test" },
  { id: "node-test", heads: ["node", "npx", "vitest", "jest", "mocha", "eslint", "tsc", "biome"], match: /^(?:node\s+--test|npx\s+|vitest|jest|mocha|eslint|tsc|biome)\b/i, kind: "test" },
  { id: "py-test", heads: ["pytest", "python", "python3", "uv", "ruff", "mypy", "pip", "pip3"], match: /^(?:pytest|python3?\s+-m\s+(?:pytest|unittest|pip)|uv\s+|ruff|mypy|pip3?\s+install)\b/i, kind: "test" },
  { id: "cargo", heads: ["cargo"], match: /^cargo\s+(?:test|build|check|clippy|nextest)\b/i, kind: "build" },
  { id: "go", heads: ["go"], match: /^go\s+(?:test|build|vet)\b/i, kind: "test" },
  { id: "docker", heads: ["docker", "kubectl", "helm"], match: /^(?:docker\s+(?:build|logs|ps|compose)|kubectl\s+(?:logs|get|describe)|helm\s+)/i, kind: "log" },
  { id: "cmake-make", heads: ["cmake", "make", "ninja", "msbuild", "dotnet", "mvn", "gradle"], match: /^(?:cmake|make|ninja|msbuild|dotnet\s+(?:build|test)|mvn|gradle)\b/i, kind: "build" },
  { id: "search", heads: ["rg", "grep", "find", "fd", "ls", "dir", "tree"], match: /^(?:rg|grep|find|fd|ls|dir|tree)\b/i, kind: "log" }
];

const RULES_BY_HEAD = new Map();
for (const rule of FILTER_RULES) {
  for (const head of rule.heads) {
    let bucket = RULES_BY_HEAD.get(head);
    if (!bucket) { bucket = []; RULES_BY_HEAD.set(head, bucket); }
    bucket.push(rule);
  }
}

const projectRulesCache = new Map();

export function inspectProjectFilterRules(cwd) {
  const filePath = cwd ? path.join(cwd, ".agy-kvguard", "filters.json") : "";
  if (!filePath || !fs.existsSync(filePath)) {
    return { path: filePath, exists: false, error: null, rules: [], loadedCount: 0, rejectedCount: 0, rejected: [] };
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > 65536) {
      return { path: filePath, exists: true, error: "filters.json exceeds 64KB", rules: [], loadedCount: 0, rejectedCount: 0, rejected: [] };
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const list = Array.isArray(raw?.rules) ? raw.rules : Array.isArray(raw) ? raw : [];
    const rules = [];
    const rejected = [];
    for (const r of list) {
      const pat = typeof r?.pattern === "string" ? r.pattern : typeof r?.match === "string" ? r.match : "";
      if (!pat || !isSafeRegex(pat)) {
        rejected.push({ id: r?.id || "custom", reason: "unsafe_or_invalid_regex" });
        continue;
      }
      rules.push({ id: String(r.id || `custom-${rules.length + 1}`), match: new RegExp(pat, "i"), kind: r.kind || "log" });
    }
    return { path: filePath, exists: true, error: null, rules, loadedCount: rules.length, rejectedCount: rejected.length, rejected };
  } catch (err) {
    return { path: filePath, exists: true, error: String(err?.message || err), rules: [], loadedCount: 0, rejectedCount: 0, rejected: [] };
  }
}

export function loadProjectFilterRules(cwd) {
  if (!cwd) return [];
  const cached = projectRulesCache.get(cwd);
  if (cached && Date.now() - cached.ts < 30_000) return cached.rules;
  const res = inspectProjectFilterRules(cwd);
  projectRulesCache.set(cwd, { ts: Date.now(), rules: res.rules });
  return res.rules;
}

export function matchFilterRule(command, { cwd = "" } = {}) {
  if (typeof command !== "string" || !command) return null;
  let s = command.trim();
  if (!s) return null;
  // Unwrap leading `cd ... && `
  if (s.charCodeAt(0) === 99 || s.charCodeAt(0) === 67) {
    const cd = resolveCdTargetCwd(s);
    if (cd) s = cd.rest;
  }
  // O(1) lookup by first whitespace-delimited token
  const sp = s.search(/\s/);
  const head = (sp === -1 ? s : s.slice(0, sp)).toLowerCase().replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
  const bucket = RULES_BY_HEAD.get(head);
  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      if (bucket[i].match.test(s)) return bucket[i];
    }
  }
  if (cwd) {
    const custom = loadProjectFilterRules(cwd);
    for (let i = 0; i < custom.length; i++) {
      if (custom[i].match.test(s)) return custom[i];
    }
  }
  return null;
}

export async function applyFilterRule(rule, output, { exitCode = 0, maxBytes = MAX_FILTERED_OUTPUT_BYTES } = {}) {
  const clean = stripAnsiAndProgress(String(output || ""));
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;

  if (clean.trimStart().startsWith("{") || clean.trimStart().startsWith("[")) {
    const crusher = await getJsonCrusher();
    const res = crusher?.smartCrushJson?.(clean, { maxBytes });
    if (res?.crushed) return res.text;
  }

  if (exitCode !== 0) {
    return compactFailureWithErrorAnchors(clean, maxBytes);
  }

  const kind = rule?.kind || "log";
  if (kind === "test") return compactPassingTestOutput(clean, maxBytes);
  if (kind === "build") return compactPassingBuildOutput(clean, maxBytes);
  return truncateHeadTailUtf8Safe(collapseRepetitiveLogTemplates(clean), maxBytes);
}
