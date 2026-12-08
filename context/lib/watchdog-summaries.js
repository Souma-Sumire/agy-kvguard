/**
 * Minimal conversation summary & recent-ID lookup helpers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeConversationId } from "./watchdog-lease-core.js";

const summaryCache = new Map();

export function clearConversationSummaryCache() {
  summaryCache.clear();
}

export function getConversationSummaryCacheStats() {
  return { size: summaryCache.size };
}

export function parseAnnotationArchivedStatus(raw) {
  if (typeof raw !== "string") return false;
  return /\barchived\s*:\s*true\b/i.test(raw);
}

export function lookupConversationSummary(_store, conversationId) {
  const id = sanitizeConversationId(conversationId);
  if (!id) return null;
  return summaryCache.get(id) || null;
}

export function lookupConversationTitle(store, conversationId) {
  return lookupConversationSummary(store, conversationId)?.title || "";
}

export function readConversationParentId(store, conversationId) {
  return lookupConversationSummary(store, conversationId)?.parentId || "";
}

export function resolveCandidateTranscriptPath(conversationId, { brainRoots = [] } = {}) {
  const id = sanitizeConversationId(conversationId);
  if (!id) return null;
  const home = os.homedir();
  const roots = [
    ...(Array.isArray(brainRoots) ? brainRoots : []),
    path.join(home, ".gemini", "antigravity", "brain")
  ];
  for (const root of roots) {
    if (!root) continue;
    for (const rel of [
      path.join(root, id, ".system_generated", "logs", "transcript.jsonl"),
      path.join(root, id, "transcript.jsonl")
    ]) {
      try {
        if (fs.existsSync(rel)) return rel;
      } catch {}
    }
  }
  return null;
}

export function queryRecentConversationIdsFromSummaryDb(limit = 20) {
  const brainDir = path.join(os.homedir(), ".gemini", "antigravity", "brain");
  try {
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    const dirs = [];
    for (const e of entries) {
      if (!e.isDirectory() || !sanitizeConversationId(e.name)) continue;
      try {
        const st = fs.statSync(path.join(brainDir, e.name));
        dirs.push({ id: e.name, mtimeMs: st.mtimeMs });
      } catch {}
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return dirs.slice(0, limit).map((d) => d.id);
  } catch {
    return [];
  }
}

export function listRecentConversationIdsFromSummaryDb(limit = 20) {
  return queryRecentConversationIdsFromSummaryDb(limit);
}
