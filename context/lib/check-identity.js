/**
 * Compact shell verification command classifier & identity normalizer.
 */
const DURATION_SUFFIX_RE = /\s*\(\s*\d+(?:\.\d+)?\s*(?:ms|s|sec|m|min)\s*\)\s*$/i;
const TEST_RE = /\b(?:vitest|jest|mocha|pytest|unittest|cargo\s+test|go\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|npm\s+test|pnpm\s+test|yarn\s+test|bun\s+test|node\s+--test|ctest|rspec|phpunit)\b/i;
const LINT_RE = /\b(?:eslint|biome|ruff|flake8|pylint|clippy|golangci-lint|stylelint|oxlint|shellcheck|rubocop|npm\s+run\s+lint|pnpm\s+(?:run\s+)?lint)\b/i;
const TYPECHECK_RE = /\b(?:tsc\b|mypy|pyright|basedpyright|cargo\s+check|go\s+vet|npm\s+run\s+typecheck|pnpm\s+(?:run\s+)?typecheck)\b/i;
const BUILD_RE = /\b(?:vite\s+build|webpack|esbuild|rollup|tsup|cargo\s+build|go\s+build|cmake\s+--build|msbuild|dotnet\s+build|mvn\s+(?:compile|package)|gradle\s+build|npm\s+run\s+build|pnpm\s+(?:run\s+)?build|make\b)\b/i;
const READONLY_HEAD_RE = /^(?:cat|head|tail|less|more|ls|dir|pwd|echo|printf|grep|rg|find|fd|wc|stat|file|which|where|type|git\s+(?:status|log|diff|show|branch|rev-parse))\b/i;

export function stripCheckDurationSuffix(text) {
  return String(text || "").replace(DURATION_SUFFIX_RE, "").trim();
}

export function classifyCheckKind(command) {
  const s = String(command || "").trim();
  if (!s) return "check";
  if (TEST_RE.test(s)) return "test";
  if (TYPECHECK_RE.test(s)) return "typecheck";
  if (LINT_RE.test(s)) return "lint";
  if (BUILD_RE.test(s)) return "build";
  return "check";
}

export function isRealVerifyCommand(command) {
  const s = String(command || "").trim();
  if (!s || READONLY_HEAD_RE.test(s)) return false;
  return classifyCheckKind(s) !== "check";
}

export function isAdhocInspectionRunCheckBlock(command) {
  const s = String(command || "").trim();
  if (!s) return true;
  return READONLY_HEAD_RE.test(s) && !isRealVerifyCommand(s);
}

export function formatCheckDisplayName(command, maxLen = 80) {
  const clean = stripCheckDurationSuffix(String(command || "").replace(/\s+/g, " ").trim());
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function normalizeClauseForIdentity(raw) {
  return stripCheckDurationSuffix(
    String(raw || "")
      .replace(/\s+/g, " ")
      .replace(/^(?:cd\s+[^;&|]+(?:&&|;)\s*)+/i, "")
      .replace(/^(?:(?:[A-Za-z_]\w*=\S+\s+)+)/, "")
      .replace(/^(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+/i, "")
      .trim()
  );
}

export function extractCheckIdentity(command, opts = {}) {
  const norm = normalizeClauseForIdentity(command);
  if (!norm) return null;
  const kind = opts.kind || classifyCheckKind(norm);
  const tokens = norm.split(/\s+/);
  const head = tokens.slice(0, 3).join(" ").toLowerCase();
  const target = tokens.find((t) => /[./\\]/.test(t) && !t.startsWith("-")) || "";
  return {
    kind,
    key: `${kind}:${head}${target ? `:${target.toLowerCase()}` : ""}`,
    displayName: formatCheckDisplayName(norm),
    normalized: norm,
    isBroad: !target
  };
}

export function doesPassResolveFailure(passId, failId) {
  if (!passId || !failId) return false;
  if (passId.key === failId.key) return true;
  if (passId.kind === failId.kind && passId.isBroad) return true;
  return false;
}

export function extractCompoundPassIdentities(command) {
  const s = String(command || "").trim();
  if (!s) return [];
  const parts = s.split(/\s*(?:&&|;)\s*/).filter(Boolean);
  const out = [];
  for (const part of parts) {
    if (!isRealVerifyCommand(part)) continue;
    const id = extractCheckIdentity(part);
    if (id) out.push(id);
  }
  return out;
}

export function extractBatchCheckIdentities(commands) {
  if (!Array.isArray(commands)) return [];
  const out = [];
  for (const c of commands) {
    const cmd = typeof c === "string" ? c : c?.command || c?.name || "";
    const id = extractCheckIdentity(cmd);
    if (id) out.push(id);
  }
  return out;
}

export function doesBatchPassResolveMissingFailure(passList, failId) {
  if (!Array.isArray(passList) || !failId) return false;
  return passList.some((p) => doesPassResolveFailure(p, failId));
}
