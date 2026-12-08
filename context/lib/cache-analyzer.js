/**
 * Fast, lean KV-cache & transcript analyzer.
 * Re-exports profile, locator, normalizer, and check-identity helpers, and
 * provides bounded tail/head-tail transcript readers and single-pass cache diagnostics.
 */
import fs from "node:fs";
import { emptyHostIdleWakeups } from "./idle-wakeup-guard.js";
import {
  CONTEXT_CRITICAL_TOKENS,
  CONTEXT_WARN_TOKENS,
  DEFAULT_CACHE_TTL_SEC,
  DEFAULT_CACHE_WRITE_MULTIPLIER,
  DEFAULT_INPUT_PRICE_PER_1M,
  computeCacheWarmth,
  computeStepCostUsd,
  resolveModelProfile
} from "./cache/profiles.js";
import {
  deduplicateTranscriptSteps,
  extractStepMaxTokenLimit,
  extractStepTokenUsage,
  parseExplicitStepIndex,
  parseTranscriptLines
} from "./cache/usage-normalizer.js";

export * from "./cache/profiles.js";
export * from "./cache/transcript-locator.js";
export * from "./cache/usage-normalizer.js";
export * from "./check-identity.js";

const SLASH_COMPACT_RE = /^\s*\/compact(?:\s|$)/i;
const COMPACT_STEP_RE = /compaction|compact_summary|conversation_compacted|context_compacted|checkpoint_compact/i;

export function isSlashCompactText(text) {
  return typeof text === "string" && SLASH_COMPACT_RE.test(text);
}

export function isSubagentStep(step) {
  if (!step || typeof step !== "object") return false;
  if (step.isSubagent || step.is_subagent || step.subagentId || step.subagent_id) return true;
  const src = String(step.source || step.role || step.type || "").toLowerCase();
  return src.includes("subagent");
}

export function extractStepText(step) {
  if (!step || typeof step !== "object") return "";
  if (typeof step.text === "string" && step.text) return step.text;
  if (typeof step.content === "string" && step.content) return step.content;
  if (typeof step.message === "string" && step.message) return step.message;
  const userInput = step.userInput || step.user_input;
  if (userInput && typeof userInput === "object") {
    if (typeof userInput.userResponse === "string") return userInput.userResponse;
    if (typeof userInput.text === "string") return userInput.text;
    if (Array.isArray(userInput.items)) {
      return userInput.items.map((it) => (typeof it === "string" ? it : it?.text || "")).filter(Boolean).join("\n");
    }
  }
  const content = step.content || step.parts || step.items;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p?.text || p?.content || ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function readFdSlice(fd, offset, length) {
  if (length <= 0) return "";
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return buf.toString("utf8", 0, total);
}

export function readTranscriptTail(filePath, maxBytes = 131072, opts = {}) {
  if (typeof filePath !== "string" || !filePath) return [];
  const cap = Math.max(4096, Math.floor(Number(maxBytes) || 131072));
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    const offset = Math.max(0, size - cap);
    let text = readFdSlice(fd, offset, size - offset);
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl !== -1 ? text.slice(nl + 1) : "";
    }
    const parsed = parseTranscriptLines(text, { preserveMalformed: Boolean(opts?.preserveMalformed) });
    return deduplicateTranscriptSteps(parsed).steps;
  } catch {
    return [];
  } finally {
    if (fd !== -1) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function readTranscriptHeadTailFixed(filePath, headBytes = 32768, tailBytes = 65536) {
  if (typeof filePath !== "string" || !filePath) return { steps: [], truncated: false };
  let fd = -1;
  try {
    fd = fs.openSync(filePath, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return { steps: [], truncated: false };
    if (size <= headBytes + tailBytes) {
      const text = readFdSlice(fd, 0, size);
      return { steps: deduplicateTranscriptSteps(parseTranscriptLines(text)).steps, truncated: false };
    }
    let headText = readFdSlice(fd, 0, headBytes);
    const lastHeadNl = headText.lastIndexOf("\n");
    if (lastHeadNl !== -1) headText = headText.slice(0, lastHeadNl);

    let tailText = readFdSlice(fd, size - tailBytes, tailBytes);
    const firstTailNl = tailText.indexOf("\n");
    if (firstTailNl !== -1) tailText = tailText.slice(firstTailNl + 1);

    const { steps } = deduplicateTranscriptSteps([
      ...parseTranscriptLines(headText),
      ...parseTranscriptLines(tailText)
    ]);
    return { steps, truncated: true };
  } catch {
    return { steps: [], truncated: false };
  } finally {
    if (fd !== -1) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseStepTimestampMs(step) {
  const raw =
    step?.timestamp ??
    step?.createdAt ??
    step?.created_at ??
    step?.metadata?.createdAt ??
    step?.metadata?.timestamp ??
    step?.ts;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw > 1e9 ? raw * 1000 : 0;
  }
  if (typeof raw === "string" && raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 1e9) return n > 1e12 ? n : n * 1000;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function isCompactionStep(step) {
  if (!step || typeof step !== "object") return false;
  const typeStr = String(step.type || step.kind || step.eventType || step.event || "");
  if (COMPACT_STEP_RE.test(typeStr)) return true;
  if (step.compaction || step.compactionEvent || step.isCompaction) return true;
  const text = extractStepText(step);
  return Boolean(text && isSlashCompactText(text));
}

function isCtxResumeCall(step) {
  if (!step || typeof step !== "object") return false;
  const raw = JSON.stringify(step.toolCall || step.tool_call || step.functionCall || step.name || "");
  return raw.includes("ctx_resume");
}

export function extractTranscriptReadState(steps) {
  const list = Array.isArray(steps) ? steps : [];
  let compactionEvent = null;
  let latestContextTokens = 0;
  let compactionCount = 0;

  for (let i = 0; i < list.length; i++) {
    const step = list[i];
    if (!step || typeof step !== "object") continue;
    const usage = extractStepTokenUsage(step);
    if (usage && usage.contextTokens > 0) {
      latestContextTokens = usage.contextTokens;
    }
    if (isCompactionStep(step)) {
      compactionCount++;
      const stepIndex = parseExplicitStepIndex(step);
      compactionEvent = {
        stepIndex: stepIndex ?? i,
        timestampMs: parseStepTimestampMs(step),
        episodeKey: `${stepIndex ?? i}:${parseStepTimestampMs(step)}`
      };
    }
  }
  return { compactionEvent, latestContextTokens, compactionCount };
}

export function inspectTranscriptReadState(filePath, { maxBytes = 131072 } = {}) {
  const steps = readTranscriptTail(filePath, maxBytes);
  return extractTranscriptReadState(steps);
}

export function inspectTranscriptCompaction(filePath, opts = {}) {
  return inspectTranscriptReadState(filePath, opts).compactionEvent;
}

export function analyzeTranscriptCache(steps, opts = {}) {
  const list = Array.isArray(steps) ? steps : [];
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  const calibratedTtl = Number(opts.calibratedTtlSec);

  let turnsWithUsage = 0;
  let currentContextTokens = 0;
  let cachedTokensTotal = 0;
  let cacheCreationTokensTotal = 0;
  let uncachedInputTokensTotal = 0;
  let outputTokensTotal = 0;
  let thinkingTokensTotal = 0;
  let estimatedInputCostUsd = 0;
  let estimatedSavedUsd = 0;
  let estimatedWastedUsd = 0;
  let currentModel = "";
  let explicitWindowTokens = 0;
  let lastPlannerAt = 0;
  let compactionCount = 0;
  let latestCompactionEvent = null;
  let ctxResumeCalledAfterCompact = false;
  let preCompactTokens = 0;
  let postCompactTokens = 0;
  let prevTurnTokens = 0;
  let prevTurnTs = 0;
  let inToolLoop = false;
  const ttlObservations = [];

  for (let i = 0; i < list.length; i++) {
    const step = list[i];
    if (!step || typeof step !== "object" || isSubagentStep(step)) continue;

    const ts = parseStepTimestampMs(step);
    if (isCompactionStep(step)) {
      compactionCount++;
      preCompactTokens = currentContextTokens;
      postCompactTokens = 0;
      ctxResumeCalledAfterCompact = false;
      const idx = parseExplicitStepIndex(step);
      latestCompactionEvent = {
        stepIndex: idx ?? i,
        timestampMs: ts,
        episodeKey: `${idx ?? i}:${ts}`
      };
    }
    if (latestCompactionEvent && isCtxResumeCall(step)) {
      ctxResumeCalledAfterCompact = true;
    }

    const stepType = String(step.type || step.role || "").toLowerCase();
    if (stepType.includes("tool")) inToolLoop = true;
    else if (stepType.includes("user")) inToolLoop = false;

    const maxLimit = extractStepMaxTokenLimit(step);
    if (maxLimit > 0) explicitWindowTokens = maxLimit;

    const usage = extractStepTokenUsage(step);
    if (!usage) continue;

    const cacheRead = Number(usage.cacheReadTokens || 0);
    const cacheCreation = Number(usage.cacheCreationTokens || 0);
    const uncachedInput = Number(usage.inputTokens || 0);
    const ctxTok = Number(usage.contextTokens || 0) || (cacheRead + cacheCreation + uncachedInput);
    if (ctxTok <= 0 && !usage.outputTokens && !usage.thinkingTokens) continue;

    turnsWithUsage++;
    if (usage.model) currentModel = usage.model;
    if (ts > 0) lastPlannerAt = ts;

    currentContextTokens = ctxTok;
    if (latestCompactionEvent && postCompactTokens === 0 && ctxTok > 0) {
      postCompactTokens = ctxTok;
    }

    cachedTokensTotal += cacheRead;
    cacheCreationTokensTotal += cacheCreation;
    uncachedInputTokensTotal += uncachedInput;
    outputTokensTotal += usage.outputTokens || 0;
    thinkingTokensTotal += usage.thinkingTokens || 0;

    const prof = resolveModelProfile(currentModel);
    const stepCost = computeStepCostUsd(usage, prof);
    estimatedInputCostUsd += stepCost.actualCostUsd || 0;
    estimatedSavedUsd += stepCost.savedUsd || 0;
    if (prevTurnTs > 0 && ts > prevTurnTs && prevTurnTokens > 20000) {
      const gapSec = Math.floor((ts - prevTurnTs) / 1000);
      const hitRatio = ctxTok > 0 ? cacheRead / ctxTok : 0;
      if (gapSec >= 30 && gapSec <= 3600) {
        ttlObservations.push({ model: currentModel, gapSec, hit: hitRatio >= 0.4, ts });
      }
      if (hitRatio < 0.15 && (cacheCreation || uncachedInput) > 20000) {
        estimatedWastedUsd += stepCost.actualCostUsd || 0;
      }
    }
    prevTurnTokens = ctxTok;
    if (ts > 0) prevTurnTs = ts;
  }

  const baseProfile = resolveModelProfile(currentModel);
  const windowTokens = explicitWindowTokens > 0 ? explicitWindowTokens : baseProfile.windowTokens || 200000;
  const windowSource = explicitWindowTokens > 0 ? "transcript" : baseProfile.windowSource || "profile";
  const modelProfile = { ...baseProfile, windowTokens, windowSource };

  const warnTokens = Math.min(CONTEXT_WARN_TOKENS, Math.floor(windowTokens * 0.65));
  const criticalTokens = Math.min(CONTEXT_CRITICAL_TOKENS, Math.floor(windowTokens * 0.82));
  const coldCompactTokens = Math.floor(warnTokens * 0.75);
  const contextUtilization = windowTokens > 0 ? currentContextTokens / windowTokens : 0;

  let watermark = "ok";
  if (currentContextTokens >= criticalTokens) watermark = "critical";
  else if (currentContextTokens >= warnTokens) watermark = "warn";

  const cacheTtlSec =
    Number.isFinite(calibratedTtl) && calibratedTtl > 0
      ? Math.floor(calibratedTtl)
      : Math.max(60, Math.floor(modelProfile.ttlSec || DEFAULT_CACHE_TTL_SEC || 300));
  const ttlSource = Number.isFinite(calibratedTtl) && calibratedTtl > 0 ? "calibrated" : "profile";
  const idleSeconds = lastPlannerAt > 0 ? Math.max(0, Math.floor((nowMs - lastPlannerAt) / 1000)) : 0;
  const ttlRemainingSec = Math.max(0, cacheTtlSec - idleSeconds);
  const warmth = computeCacheWarmth(idleSeconds, cacheTtlSec);

  const totalInput = cachedTokensTotal + cacheCreationTokensTotal + uncachedInputTokensTotal;
  const weightedHitRate = totalInput > 0 ? cachedTokensTotal / totalInput : 0;
  const postCompactRetentionRatio =
    preCompactTokens > 0 && postCompactTokens > 0 ? postCompactTokens / preCompactTokens : null;

  let compactAdvice = "none";
  if (watermark === "critical") {
    compactAdvice = compactionCount >= 2 ? "handoff_fresh_window" : "critical_compact";
  } else if (watermark === "warn") {
    compactAdvice = ttlRemainingSec <= 0 ? "opportunistic_cold_compact" : "delay_hot_cache";
  }

  return {
    turnsWithUsage,
    currentContextTokens,
    currentModel,
    modelProfile,
    windowSource,
    warnTokens,
    criticalTokens,
    coldCompactTokens,
    contextUtilization,
    watermark,
    compactAdvice,
    weightedHitRate,
    cachedTokensTotal,
    cacheCreationTokensTotal,
    uncachedInputTokensTotal,
    outputTokensTotal,
    thinkingTokensTotal,
    inputPricePer1M: modelProfile.inputPer1M || DEFAULT_INPUT_PRICE_PER_1M,
    cacheWriteMultiplier: modelProfile.cacheWriteMultiplier || DEFAULT_CACHE_WRITE_MULTIPLIER,
    estimatedInputCostUsd,
    estimatedSavedUsd,
    estimatedWastedUsd,
    cacheTtlSec,
    ttlSource,
    idleSeconds,
    ttlRemainingSec,
    ttlStatus: warmth.status || (ttlRemainingSec > 0 ? "warm" : "expired"),
    cacheTemperature: warmth.temperature || (ttlRemainingSec > 60 ? "hot" : ttlRemainingSec > 0 ? "warm" : "cold"),
    lastPlannerAt,
    compactionCount,
    latestCompactionEvent,
    compactionEpisodeKey: latestCompactionEvent?.episodeKey || "",
    ctxResumeCalledAfterCompact,
    postCompactRetentionRatio,
    inToolLoop,
    totalMediaCount: 0,
    checkStatus: null,
    loopWatch: null,
    ttlObservations,
    hostIdleWakeups: emptyHostIdleWakeups()
  };
}
