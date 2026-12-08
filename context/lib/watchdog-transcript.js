/**
 * Minimal transcript tail & subagent metadata helpers for Stop/Sidecar hooks.
 */
import fs from "node:fs";
import { isSummaryMetadataSubagent, isTtlKeepalivePrompt } from "./watchdog-lease-core.js";

export function isTrajectoryMetadataSubagent(_conversationId, meta) {
  if (!meta || typeof meta !== "object") return false;
  if (isSummaryMetadataSubagent(meta)) return true;
  if (meta.parentConversationId || meta.parent_conversation_id || meta.parentTrajectoryId || meta.parent_trajectory_id) {
    return true;
  }
  return Boolean(meta.subagentType || meta.subagent_type);
}

export function parseStepPrefillTimestampMs(step) {
  const raw = step?.timestamp ?? step?.createdAt ?? step?.created_at ?? step?.metadata?.createdAt ?? step?.ts;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : 0;
  }
  if (typeof raw === "string" && raw) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

export function parseStepPrefillTimestampInfo(step) {
  const ts = parseStepPrefillTimestampMs(step);
  return { ts, valid: ts > 0 };
}

export function readWatchdogTranscriptTail(filePath, maxBytes = 65536) {
  if (!filePath) return [];
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const offset = Math.max(0, size - maxBytes);
    const len = size - offset;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, offset);
    let text = buf.toString("utf8", 0, n);
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl !== -1 ? text.slice(nl + 1) : "";
    }
    const steps = [];
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t[0] !== "{") continue;
      try { steps.push(JSON.parse(t)); } catch {}
    }
    return steps;
  } catch {
    return [];
  } finally {
    if (fd !== -1) { try { fs.closeSync(fd); } catch {} }
  }
}

export function detectSubagentFromTranscriptSteps(steps) {
  if (!Array.isArray(steps)) return false;
  for (const s of steps.slice(0, 8)) {
    if (s?.isSubagent || s?.is_subagent || s?.parentConversationId || s?.parent_conversation_id) return true;
  }
  return false;
}

export function detectSubagentFromTranscriptFile(filePath) {
  return detectSubagentFromTranscriptSteps(readWatchdogTranscriptTail(filePath, 16384));
}

export function classifyTranscriptGenesisSteps(steps) {
  return { isSubagent: detectSubagentFromTranscriptSteps(steps), kind: "primary" };
}

export function classifyTranscriptGenesisFile(filePath) {
  return classifyTranscriptGenesisSteps(readWatchdogTranscriptTail(filePath, 16384));
}

export function inspectLatestTurnInSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  let lastTs = 0;
  let lastUserText = "";
  for (let i = list.length - 1; i >= 0; i--) {
    const s = list[i];
    if (!lastTs) lastTs = parseStepPrefillTimestampMs(s);
    const role = String(s?.role || s?.type || "").toLowerCase();
    if (!lastUserText && (role.includes("user") || role === "human")) {
      lastUserText = String(s?.text || s?.content || s?.userInput?.userResponse || "");
    }
    if (lastTs && lastUserText) break;
  }
  return {
    lastTs,
    lastUserText,
    isKeepaliveTurn: isTtlKeepalivePrompt(lastUserText)
  };
}

export function isKeepaliveTurnFlushedForRound(steps, sinceTs = 0) {
  const info = inspectLatestTurnInSteps(steps);
  return info.isKeepaliveTurn && info.lastTs >= sinceTs;
}

export function hasPendingKeepaliveColdCheck() {
  return false;
}
