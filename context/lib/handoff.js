/**
 * Compact post-compaction session recovery anchor extractor.
 * Extracts bounded user constraints (from transcript head/tail) and open tasks
 * (from brain task.md) for `ctx_resume` and `hooks/pre-invocation.mjs`.
 */
import fs from "node:fs";
import {
  extractStepText,
  findPreferredTranscriptForConversation,
  isSafeConversationId,
  isSubagentStep,
  readTranscriptHeadTailFixed,
  resolveConversationBrainDir,
  resolveConversationOwnedFile
} from "./cache-analyzer.js";
import { redactSecrets } from "./security.js";
import { truncateUtf8Safe } from "./stable-json.js";

const RESERVED_IDS = new Set([
  "default",
  "unknown",
  "global",
  "__unbound__",
  "null",
  "undefined",
  "none",
  "anonymous",
  "session"
]);

const CONSTRAINT_LINE_RE =
  /(?:禁止|严禁|不要|不得|必须|务必|只允许|只能|千万别|绝对不要|请勿|切勿|never\b|must not\b|do not\b|don't\b|forbidden\b|strictly\b|always\b|only\b)/i;

const NOISE_PREFIX_RE =
  /^(?:<SYSTEM_MESSAGE>|\[agy-kvguard|\[agy-fast|\/compact\b|```|#{1,6}\s)/i;

function isConfirmedSpecificId(id) {
  if (typeof id !== "string") return false;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (RESERVED_IDS.has(trimmed.toLowerCase())) return false;
  return isSafeConversationId(trimmed);
}

function redactAndFlatten(raw, maxBytes) {
  if (typeof raw !== "string" || !raw) return "";
  let s = raw;
  if (typeof s.toWellFormed === "function") s = s.toWellFormed();
  const clean = redactSecrets(s)
    .text.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return truncateUtf8Safe(clean, maxBytes);
}

function extractUserConstraintsFromTranscript(conversationId, brainRoots, { includeDefaultRoots = true } = {}) {
  const transcriptPath = findPreferredTranscriptForConversation(conversationId, {
    brainRoots,
    includeDefaultRoots
  });
  if (!transcriptPath) return [];
  const headTail = readTranscriptHeadTailFixed(transcriptPath);
  const steps = Array.isArray(headTail?.steps) ? headTail.steps : [];
  const seen = new Set();
  const out = [];

  for (const step of steps) {
    if (!step || isSubagentStep(step)) continue;
    const role = String(step.role || step.type || step.sender || "").toLowerCase();
    if (!role.includes("user") && role !== "human") continue;
    const text = extractStepText(step);
    if (!text) continue;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/^[-*•\d.)\s]+/, "").trim();
      if (line.length < 6 || line.length > 360) continue;
      if (NOISE_PREFIX_RE.test(line)) continue;
      if (!CONSTRAINT_LINE_RE.test(line)) continue;
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
      if (out.length >= 6) return out;
    }
  }
  return out;
}

function extractOpenTasksFromBrain(conversationId, brainRoots, convDirInfo, { includeDefaultRoots = true } = {}) {
  const taskPath = resolveConversationOwnedFile(conversationId, "task.md", {
    brainRoots,
    convDirInfo,
    includeDefaultRoots
  });
  if (!taskPath) return [];
  let content = "";
  try {
    const stat = fs.statSync(taskPath);
    if (!stat.isFile() || stat.size > 512 * 1024) return [];
    content = fs.readFileSync(taskPath, "utf8");
  } catch {
    return [];
  }

  const openItems = [];
  for (const line of content.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[([ /])\]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const text = m[2].replace(/\s*<!--[\s\S]*?-->\s*/g, " ").trim();
    if (!text) continue;
    openItems.push({ marker: m[1], text });
    if (openItems.length >= 12) break;
  }
  return openItems;
}

export function extractSessionRecoveryAnchors(
  conversationId,
  { brainRoots = [], includeDefaultRoots = true } = {}
) {
  const empty = { userConstraints: [], openTasks: [] };
  try {
    if (!isConfirmedSpecificId(conversationId)) return empty;
    const convDirInfo = resolveConversationBrainDir(conversationId, brainRoots, { includeDefaultRoots });
    if (!convDirInfo) return empty;

    const rawConstraints = extractUserConstraintsFromTranscript(conversationId, brainRoots, {
      includeDefaultRoots
    });
    const rawTasks = extractOpenTasksFromBrain(conversationId, brainRoots, convDirInfo, {
      includeDefaultRoots
    });

    const userConstraints = [];
    let cBytes = 0;
    for (const raw of rawConstraints) {
      if (userConstraints.length >= 3) break;
      const remaining = 320 - cBytes;
      if (remaining < 24) break;
      const clean = redactAndFlatten(raw, remaining);
      if (!clean) continue;
      const b = Buffer.byteLength(clean, "utf8");
      if (cBytes + b > 320) continue;
      cBytes += b;
      userConstraints.push(clean);
    }

    const openTasks = [];
    let tBytes = 0;
    for (const item of rawTasks) {
      if (openTasks.length >= 5) break;
      const formatted = `[${item.marker === "/" ? "/" : " "}] ${item.text}`;
      const remaining = 400 - tBytes;
      if (remaining < 16) break;
      const clean = redactAndFlatten(formatted, remaining);
      if (!clean) continue;
      const b = Buffer.byteLength(clean, "utf8");
      if (tBytes + b > 400) continue;
      tBytes += b;
      openTasks.push(clean);
    }

    return { userConstraints, openTasks };
  } catch {
    return empty;
  }
}
