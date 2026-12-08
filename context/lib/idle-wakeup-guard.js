import fs from "node:fs";
import path from "node:path";
import { parseExplicitStepIndex } from "./cache/usage-normalizer.js";

const preamble = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
const header = /^\[Message\]\s+timestamp=\S+\s+sender=system\s+(?:priority=\S+\s+)?content=/;
const notice = /^\[Notice\]\s+The conversation has been idle for (\d+)m with background tasks or subagents still running\.(?: You can check their status or stop anything that is stuck or no longer needed\.)?$/;

function idleNoticeMatch(text) {
  if (typeof text !== "string") return null;
  let body = text.trim();
  if (body.startsWith(preamble)) body = body.slice(preamble.length).trim();
  if (body.startsWith("<SYSTEM_MESSAGE>") && body.endsWith("</SYSTEM_MESSAGE>")) {
    body = body.slice("<SYSTEM_MESSAGE>".length, -"</SYSTEM_MESSAGE>".length).trim();
  }
  return notice.exec(body.replace(header, ""));
}

export function isHostIdleWakeupNoticeText(text) {
  return Boolean(idleNoticeMatch(text));
}

export function idleWakeupMinutes(step) {
  if (step?.type !== "SYSTEM_MESSAGE" || (step.source && step.source !== "SYSTEM")) return null;
  const match = idleNoticeMatch(step.content ?? step.text);
  return match ? Number(match[1]) : null;
}

export function inspectTrailingStepsForIdleWakeup(steps) {
  const boundary = steps.findLastIndex(step => step?.type === "PLANNER_RESPONSE");
  let hasOtherTraffic = false;
  let hasUserInput = false;
  let idleMinutes = null;
  let noticeStepIndex = null;
  let noticeCreatedAt = null;
  let prevIndex = parseExplicitStepIndex(steps[boundary]);
  for (let i = boundary + 1; i < steps.length; i++) {
    const step = steps[i];
    const index = parseExplicitStepIndex(step);
    const minutes = idleWakeupMinutes(step);
    if (prevIndex !== null && index !== null && index !== prevIndex + 1) hasOtherTraffic = true;
    prevIndex = index;
    if (minutes === null) {
      hasOtherTraffic = true;
      if (step?.type === "USER_INPUT") hasUserInput = true;
    } else {
      idleMinutes = minutes;
      noticeStepIndex = index;
      noticeCreatedAt = step.created_at ?? null;
    }
  }
  const knownStart = boundary >= 0 || parseExplicitStepIndex(steps[0]) === 0;
  return { matched: knownStart && idleMinutes !== null && !hasOtherTraffic,
    idleMinutes, noticeStepIndex, noticeCreatedAt, hasOtherTraffic, hasUserInput,
    lastStepIndex: parseExplicitStepIndex(steps.at(-1)) };
}

export function recheckTranscriptAfterFlushGap(steps, initialNumSteps, read, sleep = waitMs) {
  let tail = inspectTrailingStepsForIdleWakeup(steps);
  for (const ms of [40, 80]) {
    if (tail.hasUserInput || tail.lastStepIndex === null || !(initialNumSteps > tail.lastStepIndex + 1)) break;
    sleep(ms);
    steps = read();
    tail = inspectTrailingStepsForIdleWakeup(steps);
  }
  const incomplete = initialNumSteps !== null &&
    (tail.lastStepIndex === null || initialNumSteps > tail.lastStepIndex + 1);
  return { steps, matched: tail.matched && !incomplete };
}

function waitMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const messageIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function pendingMessageIds(directory) {
  const dir = fs.opendirSync(directory);
  try {
    const ids = [];
    let entry;
    while ((entry = dir.readSync())) {
      if (ids.length >= 32 || !entry.isFile() || !messageIdPattern.test(entry.name) ||
          fs.lstatSync(path.join(directory, entry.name)).size !== 0) return null;
      ids.push(entry.name);
    }
    return ids.sort();
  } finally {
    dir.closeSync();
  }
}

// hub 2.38 can invoke PreInvocation before appending a pending notice to either transcript.
// Only the current queue is authoritative. Already-delivered messages must never suppress a turn.
function inspectPendingIdleMessages(transcriptPath, conversationId, plannerTimestamp) {
  const logs = path.dirname(transcriptPath);
  const generated = path.dirname(logs);
  if (!path.isAbsolute(transcriptPath) || !/^transcript(?:_full)?\.jsonl$/.test(path.basename(transcriptPath)) ||
      path.basename(logs) !== "logs" || path.basename(generated) !== ".system_generated") return "empty";
  if (path.basename(path.dirname(generated)) !== conversationId) return "unknown";

  const messages = path.join(generated, "messages");
  const pending = path.join(messages, "undelivered");
  try {
    for (const directory of [messages, pending]) {
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!stat) return "empty";
      if (!stat.isDirectory()) return "unknown";
    }
    const ids = pendingMessageIds(pending);
    if (!ids) return "unknown";
    if (!ids.length) return "empty";

    const plannerTime = Date.parse(plannerTimestamp);
    if (!Number.isFinite(plannerTime)) return "unknown";
    for (const id of ids) {
      const file = path.join(messages, id + ".json");
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16384 || stat.size === 0) return "unknown";
      const message = JSON.parse(fs.readFileSync(file, "utf8"));
      if (message?.id !== id || message.recipient !== conversationId || message.sender !== "system" ||
          !(Date.parse(message.timestamp) > plannerTime) || typeof message.content !== "string" ||
          !notice.test(message.content.trim())) return "unknown";
    }
    // A delivery or concurrent enqueue during classification invalidates this observation.
    return pendingMessageIds(pending)?.join(",") === ids.join(",") ? "idle" : "unknown";
  } catch {
    return "unknown";
  }
}

export function matchesIdleWakeupAtEntry(checked, initialNumSteps, transcriptPath, conversationId) {
  const last = checked.steps.at(-1);
  const index = parseExplicitStepIndex(last);
  const atPlanner = last?.type === "PLANNER_RESPONSE" && index !== null && initialNumSteps === index + 1;
  if (!checked.matched && !atPlanner) return false;
  const planner = atPlanner ? last : checked.steps.findLast(step => step?.type === "PLANNER_RESPONSE");
  const pending = inspectPendingIdleMessages(transcriptPath, conversationId, planner?.created_at);
  return pending !== "unknown" && (checked.matched || pending === "idle");
}

export function emptyHostIdleWakeups() {
  return { count: 0, coldMissCount: 0, estimatedInputTokens: 0, estimatedCostUsd: 0, latestAt: null };
}
