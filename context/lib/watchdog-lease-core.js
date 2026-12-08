/**
 * Ultra-lightweight KV-cache lease R/W and hook transition helpers.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isHighReasoningModel } from "./cache/profiles.js";
import { truncateUtf8Safe } from "./stable-json.js";

export { isHighReasoningModel, truncateUtf8Safe };

export const WATCHDOG_LEASE_PREFIX = "watchdog:lease:";
export const WATCHDOG_PHASES = Object.freeze({
  IDLE: "idle",
  LLM: "llm",
  TOOL: "tool",
  SUBAGENT: "subagent",
  RUNNING: "running"
});

export const TTL_KEEPALIVE_PROMPT_RE = /\[agy-kvguard\s+TTL(?:保活| Keepalive)/i;
export const HEADLESS_FINISH_PROMPT_RE = /^\s*(?:continue|resume|proceed|finish|done)\s*$/i;
export const SUBAGENT_ROLE_RE = /\b(?:subagent|worker|researcher|browser_subagent|swarm)\b/i;
export const SUBAGENT_TOOL_RE = /\b(?:invoke_subagent|browser_subagent|run_workflow|swarm)\b/i;
export const SLOW_GEN_TOOL_RE = /\b(?:generate_image|image-generator|run_workflow|browser)\b/i;
export const KNOWN_MCP_TOOL_RE = /^(?:mcp_|call_mcp_tool$)/i;
export const LONG_MCP_TOOL_RE = /\b(?:ctx_execute|ctx_batch|run_checks)\b/i;

let summaryLookupFn = null;
export function registerSummaryLookup(fn) {
  summaryLookupFn = typeof fn === "function" ? fn : null;
}

export function sanitizeConversationId(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  return s && s.length <= 128 && /^[A-Za-z0-9._-]+$/.test(s) ? s : "";
}

export function getWatchdogLeaseKey(conversationId) {
  const id = sanitizeConversationId(conversationId);
  return id ? `${WATCHDOG_LEASE_PREFIX}${id}` : "";
}

export function sanitizeWatchdogText(raw, maxBytes = 240) {
  const clean = String(raw || "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return truncateUtf8Safe(clean, maxBytes);
}

export function sanitizeCwd(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  return s ? path.resolve(s) : "";
}

export function decodeFileUriOrPath(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const s = raw.trim();
  if (/^file:\/\//i.test(s)) {
    try { return fileURLToPath(s); } catch { return ""; }
  }
  return s;
}

export function parseWorkspaceUriToPath(raw) {
  return decodeFileUriOrPath(raw);
}

export function isSameWorkspacePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function formatWorkspaceWindowLabel(cwd) {
  if (!cwd) return "";
  return path.basename(path.resolve(String(cwd)));
}

export function parseMaybeJsonObj(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const p = JSON.parse(raw);
    return p && typeof p === "object" && !Array.isArray(p) ? p : null;
  } catch {
    return null;
  }
}

export function extractBareToolName(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const idx = s.lastIndexOf(":");
  return idx !== -1 ? s.slice(idx + 1) : s;
}

export function extractPayloadWorkspaceRoot(payload = {}) {
  return sanitizeCwd(
    payload?.cwd ||
      payload?.workspaceRoot ||
      payload?.workspace_root ||
      payload?.workspaceDir ||
      process.env.ANTIGRAVITY_WORKSPACE_ROOT ||
      ""
  );
}

export function extractInlinePayloadTitle(payload = {}) {
  const raw = payload?.title || payload?.conversationTitle || payload?.conversation_title || "";
  return sanitizeWatchdogText(raw, 120);
}

export function isTtlKeepalivePrompt(text) {
  return typeof text === "string" && TTL_KEEPALIVE_PROMPT_RE.test(text);
}

export function isHeadlessWorkerPrompt(text) {
  return typeof text === "string" && HEADLESS_FINISH_PROMPT_RE.test(text);
}

export function isCliTranscriptPath(p) {
  return typeof p === "string" && /[\\/]cli[\\/]/i.test(p);
}

export function isSubagentLeasePayload(payload = {}) {
  if (!payload || typeof payload !== "object") return false;
  if (payload.isSubagent || payload.is_subagent || payload.parent_conversation_id || payload.parentConversationId) {
    return true;
  }
  return Boolean(payload.role && SUBAGENT_ROLE_RE.test(String(payload.role)));
}

export function isSummaryMetadataSubagent(meta) {
  if (!meta || typeof meta !== "object") return false;
  return Boolean(meta.isSubagent || meta.parentId || meta.parent_id || (meta.role && SUBAGENT_ROLE_RE.test(String(meta.role))));
}

export function classifyToolExecutionKind(toolName) {
  const bare = extractBareToolName(toolName).toLowerCase();
  if (SUBAGENT_TOOL_RE.test(bare)) return "subagent";
  if (bare === "run_command" || LONG_MCP_TOOL_RE.test(bare)) return "command";
  return "fast";
}

export function getToolTimeoutTier(toolName) {
  return classifyToolExecutionKind(toolName);
}

export function deriveLlmSubphase(model) {
  return isHighReasoningModel(model) ? "reasoning" : "standard";
}

export function computeCausalTurnLlmFloorTs(lease, nowMs = Date.now()) {
  const ts = Number(lease?.phaseChangedTs || lease?.updatedTs || 0);
  return ts > 0 && ts <= nowMs ? ts : nowMs;
}

export function normalizeWatchdogLease(raw, conversationId = "") {
  if (!raw || typeof raw !== "object") return null;
  const id = sanitizeConversationId(raw.conversationId || conversationId);
  if (!id) return null;
  return {
    ...raw,
    conversationId: id,
    phase: String(raw.phase || WATCHDOG_PHASES.IDLE),
    updatedTs: Number(raw.updatedTs || Date.now()),
    idleAnchorTs: Number(raw.idleAnchorTs || raw.updatedTs || 0),
    contextTokens: Number(raw.contextTokens || raw.lastContextTokens || 0),
    isSubagent: Boolean(raw.isSubagent)
  };
}

export function readWatchdogLease(store, conversationId) {
  const key = getWatchdogLeaseKey(conversationId);
  if (!key || !store || typeof store.getMeta !== "function") return null;
  const raw = store.getMeta(key);
  if (!raw) return null;
  const parsed = parseMaybeJsonObj(raw);
  return normalizeWatchdogLease(parsed, conversationId);
}

export function writeWatchdogLease(store, conversationId, lease) {
  const key = getWatchdogLeaseKey(conversationId);
  if (!key || !store || typeof store.setMeta !== "function") return false;
  const norm = normalizeWatchdogLease(lease, conversationId);
  if (!norm) return false;
  store.setMeta(key, JSON.stringify(norm));
  return true;
}

export function writeWatchdogLeaseIfUnchanged(store, conversationId, _prevRaw, nextLease) {
  return writeWatchdogLease(store, conversationId, nextLease);
}

export function deleteWatchdogLeaseIfUnchanged(store, conversationId) {
  const key = getWatchdogLeaseKey(conversationId);
  if (!key || !store || typeof store.deleteMeta !== "function") return false;
  store.deleteMeta(key);
  return true;
}

export function listWatchdogLeases(store) {
  if (!store || typeof store.listMetaByPrefix !== "function") return [];
  const rows = store.listMetaByPrefix(WATCHDOG_LEASE_PREFIX);
  const out = [];
  for (const r of rows) {
    const id = String(r.key || "").slice(WATCHDOG_LEASE_PREFIX.length);
    const parsed = normalizeWatchdogLease(parseMaybeJsonObj(r.value), id);
    if (parsed) out.push(parsed);
  }
  return out;
}

export function recordHookLeaseTransition(store, conversationId, patch = {}) {
  const id = sanitizeConversationId(conversationId);
  if (!id || !store) return null;
  const now = Number(patch.nowMs || Date.now());
  const prev = readWatchdogLease(store, id) || { conversationId: id };
  const nextPhase = String(patch.phase || prev.phase || WATCHDOG_PHASES.IDLE);
  const next = {
    ...prev,
    ...patch,
    conversationId: id,
    phase: nextPhase,
    updatedTs: now,
    phaseChangedTs: nextPhase !== prev.phase ? now : prev.phaseChangedTs || now
  };
  if ((nextPhase === WATCHDOG_PHASES.IDLE || nextPhase === WATCHDOG_PHASES.LLM) && !patch.preserveIdleAnchor) {
    next.idleAnchorTs = Number(patch.idleAnchorTs || now);
  }
  if (!next.title && summaryLookupFn) {
    try {
      const s = summaryLookupFn(store, id);
      if (s?.title) next.title = s.title;
      if (s?.isSubagent) next.isSubagent = true;
    } catch {}
  }
  writeWatchdogLease(store, id, next);
  return next;
}
