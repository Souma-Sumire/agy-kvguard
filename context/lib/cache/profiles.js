/**
 * Model-aware KV-cache profiles, warmth classification, high-reasoning detection,
 * and write-surcharge + thinking-token cost math.
 */
export const DEFAULT_CACHE_TTL_SEC = 300; // 5 min standard prompt-cache idle TTL
export const CONTEXT_WARN_TOKENS = 130000;
export const CONTEXT_CRITICAL_TOKENS = 160000;
export const MIN_CACHEABLE_CONTEXT_TOKENS = 4000;
export const BUST_DROP_RATIO = 0.70;
export const DEFAULT_CACHE_DISCOUNT_RATE = 0.90;
export const DEFAULT_INPUT_PRICE_PER_1M = 2.50;
export const DEFAULT_CACHE_WRITE_MULTIPLIER = 1.0;
export const DEFAULT_MEDIA_EST_TOKENS = 1600;

const GEMINI4_CARBON_PHASE2_MS = Date.parse("2026-12-01T00:00:00Z");
const LOW_TIER_WORD_RE = /(?:^|[-_/\s(])low(?:$|[-_/\s)])/i;
const LOW_OR_MEDIUM_EFFORT_RE = /(?:^|[-_/\s(])(?:low|medium|med|minimal)(?:$|[-_/\s)])/i;
const HIGH_REASONING_MODEL_RE =
  /(?:^|[-_/\s(])(?:high|xhigh)(?:$|[-_/\s)])|thinking|(?:^|[-_/\s(])o[134](?:$|[-_/\s.)])|deepseek[-_/\s]?r1|(?:^|[-_/\s(])(?:opus|fable)(?:$|[-_/\s).\d])|gemini[-_/\s]?4(?:[-_/\s.])?(?:carbon|argon|neon)(?:$|[-_/\s.\d])|orchestrator[-_/\s._]*neon/i;

const WARN_WINDOW_RATIO = 0.65;
const CRITICAL_WINDOW_RATIO = 0.80;
const COLD_COMPACT_WINDOW_RATIO = 0.30;
const DELAY_HOT_WINDOW_RATIO = 0.15;
export const HIGH_REASONING_SOFT_COMPACT_RATIO = 0.50;

/**
 * Lightweight model-aware KV-cache profile table (ordered most-specific first).
 * Derives practical context window, default idle TTL, prompt-cache read discount,
 * API reference input price (USD / 1M tokens), and cache-write multipliers (5m & 1h).
 * Unknown/generic models safely fall back to the 200k / 300s / 90% profile (130k warn / 160k critical).
 */
export const MODEL_CACHE_PROFILES = Object.freeze([
  // Claude 4 / 4.5 / 4.6 / 5 & Orchestrator Opus (explicit cache write surcharge: 1.25x for 5m TTL, 2.0x for 1h TTL)
  {
    id: "claude-1m",
    pattern: /(?:claude|orchestrator[-_/\s]?opus).*(?:^|[-_/\s[(])(?:1m|1000k)\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.90,
    inputPer1M: 3.00,
    cacheWriteMultiplier: 1.25,
    cacheWrite1hMultiplier: 2.0
  },
  {
    id: "claude-200k",
    pattern: /claude|orchestrator[-_/\s]?opus/i,
    windowTokens: 200000,
    ttlSec: 300,
    cacheDiscountRate: 0.90,
    inputPer1M: 3.00,
    cacheWriteMultiplier: 1.25,
    cacheWrite1hMultiplier: 2.0
  },
  // Gemini Flash family (matched before generic versioned Gemini profiles for accurate Flash reference pricing,
  // excluding Antigravity Gemini 4 worker codename `gemini-flash-worker-agy`)
  {
    id: "gemini-flash-1m",
    pattern: /gemini(?!.*flash[-_/\s]?worker[-_/\s]?agy(?:$|[-_/\s.\d])).*flash/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.90,
    inputPer1M: 0.30,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  // Gemini 4 & Antigravity next-gen codenames (Neon / Carbon / Argon / Hydrogen / Helix / Orchestrator / Flash Worker)
  // Antigravity host enforces auto-compaction at 512k by default; honor explicit 1m/1000k tags first.
  // Gemini 4 uses implicit caching only: 95% cache read discount, 4,096-token minimum, and 2,050-token
  // multi-turn delta threshold (smaller additions re-process the trailing 2,050 tokens at standard rate).
  {
    id: "gemini-4-1m",
    pattern:
      /(?:gemini[-_/\s]?4(?:\.\d+)?\b|(?:^|[-_/\s.])(?:neon|carbon|argon|hydrogen|helix|gemini[-_/\s]?pro[-_/\s]?orchestrator|gemini[-_/\s]?flash[-_/\s]?worker[-_/\s]?agy)(?=$|[-_/\s.\d])).*(?:[-_/\s[(])(?:1m|1000k)\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.95,
    inputPer1M: 2.00,
    minCacheableTokens: 4096,
    minTurnDeltaForFullCache: 2050,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gemini-4-512k",
    pattern:
      /(?:gemini[-_/\s]?4(?:\.\d+)?\b|(?:^|[-_/\s.])(?:neon|carbon|argon|hydrogen|helix|gemini[-_/\s]?pro[-_/\s]?orchestrator|gemini[-_/\s]?flash[-_/\s]?worker[-_/\s]?agy)(?:$|[-_/\s.\d]))/i,
    windowTokens: 512000,
    ttlSec: 300,
    cacheDiscountRate: 0.95,
    inputPer1M: 2.00,
    minCacheableTokens: 4096,
    minTurnDeltaForFullCache: 2050,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gemini-3-1m",
    pattern: /gemini[-_/\s]?3(?:\.\d+)?\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.90,
    inputPer1M: 2.00,
    minCacheableTokens: 4096,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gemini-2.5-1m",
    pattern: /gemini[-_/\s]?2(?:\.\d+)?\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.75,
    inputPer1M: 1.25,
    minCacheableTokens: 2048,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gemini-1.5-1m",
    pattern: /gemini[-_/\s]?1\.5\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.75,
    inputPer1M: 1.25,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gemini-1m",
    pattern: /gemini.*1m\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.90,
    inputPer1M: 2.00,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  // OpenAI GPT-4.1 / GPT-5 / GPT-4o / o1,o3,o4
  {
    id: "gpt-4.1-1m",
    pattern: /gpt[-_]?4\.1\b/i,
    windowTokens: 1000000,
    ttlSec: 300,
    cacheDiscountRate: 0.75,
    inputPer1M: 2.00,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gpt-5-400k",
    pattern: /gpt[-_]?5(?:\.\d+)?\b/i,
    windowTokens: 400000,
    ttlSec: 300,
    cacheDiscountRate: 0.90,
    inputPer1M: 1.25,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "gpt-4o-128k",
    pattern: /gpt[-_]?4o\b/i,
    windowTokens: 128000,
    ttlSec: 300,
    cacheDiscountRate: 0.50,
    inputPer1M: 2.50,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "openai-o-200k",
    pattern: /(?:^|[-_/\s])o[134](?:[-_/\s.]|$)/i,
    windowTokens: 200000,
    ttlSec: 300,
    cacheDiscountRate: 0.75,
    inputPer1M: 2.00,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "deepseek-1m",
    pattern: /deepseek.*(?:^|[-_/\s[(])(?:1m|1000k)\b/i,
    windowTokens: 1000000,
    reservedOutputTokens: 256000,
    ttlSec: 600,
    cacheDiscountRate: 0.90,
    inputPer1M: 0.28,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "deepseek-128k",
    pattern: /deepseek/i,
    windowTokens: 128000,
    ttlSec: 600,
    cacheDiscountRate: 0.90,
    inputPer1M: 0.28,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "qwen-256k",
    pattern: /qwen.*(?:coder|256k|3\b)/i,
    windowTokens: 256000,
    ttlSec: 300,
    cacheDiscountRate: 0.80,
    inputPer1M: 0.80,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  },
  {
    id: "qwen-128k",
    pattern: /qwen/i,
    windowTokens: 128000,
    ttlSec: 300,
    cacheDiscountRate: 0.80,
    inputPer1M: 0.40,
    cacheWriteMultiplier: 1.0,
    cacheWrite1hMultiplier: 1.0
  }
]);

const DEFAULT_MODEL_PROFILE = Object.freeze({
  id: "default-200k",
  windowTokens: 200000,
  reservedOutputTokens: 0,
  ttlSec: DEFAULT_CACHE_TTL_SEC,
  cacheDiscountRate: DEFAULT_CACHE_DISCOUNT_RATE,
  inputPer1M: DEFAULT_INPUT_PRICE_PER_1M,
  minCacheableTokens: MIN_CACHEABLE_CONTEXT_TOKENS,
  minTurnDeltaForFullCache: 0,
  cacheWriteMultiplier: DEFAULT_CACHE_WRITE_MULTIPLIER,
  cacheWrite1hMultiplier: DEFAULT_CACHE_WRITE_MULTIPLIER
});

function matchModelProfile(rawModelName) {
  if (!rawModelName) return DEFAULT_MODEL_PROFILE;
  for (const p of MODEL_CACHE_PROFILES) {
    if (p.pattern.test(rawModelName)) {
      return p;
    }
  }
  return DEFAULT_MODEL_PROFILE;
}

/**
 * Single source of truth for per-model reference pricing, cache read discount, and cache-write multipliers.
 * Drives both `resolveModelProfile()` and `resolveModelPricing()` to eliminate rate drift.
 */
function resolveCanonicalModelRates(rawModelName, matchedProfile, atMs = null) {
  const matched = matchedProfile || DEFAULT_MODEL_PROFILE;
  const lower = typeof rawModelName === "string" ? rawModelName.trim().toLowerCase() : "";
  const phase2 = Number.isFinite(atMs) ? atMs >= GEMINI4_CARBON_PHASE2_MS : true;

  let inputPer1M = matched.inputPer1M ?? DEFAULT_INPUT_PRICE_PER_1M;
  let cacheDiscountRate = matched.cacheDiscountRate ?? DEFAULT_CACHE_DISCOUNT_RATE;
  let cacheReadPer1M = Number((inputPer1M * (1 - cacheDiscountRate)).toFixed(6));
  let outputPer1M = Number((inputPer1M * 5).toFixed(6));
  let cacheWriteMultiplier = matched.cacheWriteMultiplier ?? DEFAULT_CACHE_WRITE_MULTIPLIER;
  let cacheWrite1hMultiplier = matched.cacheWrite1hMultiplier ?? cacheWriteMultiplier;

  if (lower) {
    if (/(?:^|[-_/\s.])neon(?:$|[-_/\s.\d])/.test(lower)) {
      inputPer1M = 3.0;
      cacheDiscountRate = 0.95;
      cacheReadPer1M = 0.15;
      outputPer1M = 15.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (
      /(?:^|[-_/\s.])(?:carbon|argon)(?:$|[-_/\s.\d])/.test(lower) ||
      /(?:^|[-_/\s.])gemini[-_/\s]?pro[-_/\s]?orchestrator(?:$|[-_/\s.\d])/.test(lower)
    ) {
      inputPer1M = phase2 ? 4.0 : 2.0;
      cacheDiscountRate = 0.95;
      cacheReadPer1M = phase2 ? 0.2 : 0.1;
      outputPer1M = phase2 ? 20.0 : 10.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (
      /(?:^|[-_/\s.])hydrogen(?:$|[-_/\s.\d])/.test(lower) ||
      /(?:^|[-_/\s.])gemini[-_/\s]?flash[-_/\s]?worker[-_/\s]?agy(?:$|[-_/\s.\d])/.test(lower)
    ) {
      inputPer1M = 1.5;
      cacheDiscountRate = 0.95;
      cacheReadPer1M = 0.075;
      outputPer1M = 7.5;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/(?:^|[-_/\s.])helix(?:$|[-_/\s.\d])/.test(lower)) {
      inputPer1M = 0.3;
      cacheDiscountRate = 0.95;
      cacheReadPer1M = 0.015;
      outputPer1M = 2.5;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?3\.[678][-_/\s]?flash/.test(lower)) {
      cacheDiscountRate = 0.90;
      if (LOW_TIER_WORD_RE.test(lower)) {
        inputPer1M = 0.3;
        cacheReadPer1M = 0.03;
        outputPer1M = 2.5;
      } else {
        inputPer1M = 0.75;
        cacheReadPer1M = 0.075;
        outputPer1M = 3.75;
      }
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?3\.5[-_/\s]?flash[-_/\s]?lite/.test(lower)) {
      inputPer1M = 0.3;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.03;
      outputPer1M = 2.5;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?3\.5[-_/\s]?flash/.test(lower)) {
      inputPer1M = 1.5;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.15;
      outputPer1M = 9.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?3\.1[-_/\s]?pro|gemini[-_/\s]?pro[-_/\s]?(?:default|agent|b)\b/.test(lower)) {
      inputPer1M = 2.0;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.2;
      outputPer1M = 12.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?2\.5[-_/\s]?pro/.test(lower)) {
      inputPer1M = 1.25;
      cacheDiscountRate = 0.75;
      cacheReadPer1M = 0.3125;
      outputPer1M = 10.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?2\.5[-_/\s]?flash[-_/\s]?lite/.test(lower)) {
      inputPer1M = 0.1;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.01;
      outputPer1M = 0.4;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gemini[-_/\s]?2\.5[-_/\s]?flash/.test(lower)) {
      inputPer1M = 0.3;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.03;
      outputPer1M = 2.5;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/claude[-_/\s]?fable[-_/\s]?5[-_.]?2/.test(lower)) {
      inputPer1M = 8.0;
      cacheDiscountRate = 0.975;
      cacheReadPer1M = 0.2;
      outputPer1M = 40.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/claude[-_/\s]?opus[-_/\s]?5[-_.]?5|orchestrator[-_/\s]?opus[-_/\s]?5[-_.]?5/.test(lower)) {
      inputPer1M = 4.0;
      cacheDiscountRate = 0.95;
      cacheReadPer1M = 0.2;
      outputPer1M = 20.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (
      /claude[-_/\s]?opus[-_/\s]?(?:4[-_.]?[5678]|5\b)/.test(lower) ||
      (/claude/.test(lower) && /opus/.test(lower) && /(?:^|[^0-9])4[._-][5678](?:$|[^0-9])/.test(lower))
    ) {
      inputPer1M = 5.0;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.5;
      outputPer1M = 25.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/claude[-_/\s]?sonnet[-_/\s]?5[-_.]?5/.test(lower)) {
      inputPer1M = 2.0;
      cacheDiscountRate = 0.95;
      cacheReadPer1M = 0.1;
      outputPer1M = 10.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/claude[-_/\s]?haiku[-_/\s]?5[-_.]?5/.test(lower)) {
      inputPer1M = 0.1;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.01;
      outputPer1M = 0.5;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/claude/.test(lower) && /haiku/.test(lower)) {
      inputPer1M = 1.0;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.1;
      outputPer1M = 5.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/claude/.test(lower) && /sonnet/.test(lower)) {
      inputPer1M = 3.0;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.3;
      outputPer1M = 15.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/(?:claude|orchestrator[-_/\s]?opus)/.test(lower) && /opus/.test(lower)) {
      inputPer1M = 15.0;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 1.5;
      outputPer1M = 75.0;
      cacheWriteMultiplier = 1.25;
      cacheWrite1hMultiplier = 2.0;
    } else if (/gpt[-_/\s]?5\.4\b/.test(lower)) {
      inputPer1M = 2.5;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.25;
      outputPer1M = 15.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gpt[-_/\s]?5(?:\.\d+)?\b/.test(lower)) {
      inputPer1M = 1.25;
      cacheDiscountRate = 0.90;
      cacheReadPer1M = 0.125;
      outputPer1M = 10.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gpt[-_/\s]?4\.1\b/.test(lower)) {
      inputPer1M = 2.0;
      cacheDiscountRate = 0.75;
      cacheReadPer1M = 0.5;
      outputPer1M = 8.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    } else if (/gpt[-_/\s]?4o\b/.test(lower)) {
      inputPer1M = 2.5;
      cacheDiscountRate = 0.50;
      cacheReadPer1M = 1.25;
      outputPer1M = 10.0;
      cacheWriteMultiplier = 1.0;
      cacheWrite1hMultiplier = 1.0;
    }
  }

  return {
    inputPer1M,
    cacheDiscountRate,
    cacheReadPer1M,
    outputPer1M,
    cacheWriteMultiplier,
    cacheWrite1hMultiplier
  };
}

function resolveMinCacheableTokens(matched, rawModelName) {
  if (matched.id === "gemini-flash-1m" && rawModelName) {
    if (/gemini[-_/\s]?[34](?:\.\d+)?\b/i.test(rawModelName)) return 4096;
    if (/gemini[-_/\s]?2\.5\b/i.test(rawModelName)) return 2048;
  }
  return matched.minCacheableTokens ?? MIN_CACHEABLE_CONTEXT_TOKENS;
}

/** Match model name against lightweight model profile table and compute proportional watermarks */
export function resolveModelProfile(modelName, { maxOutputTokens = null, atMs = null } = {}) {
  const raw = typeof modelName === "string" ? modelName.trim() : "";
  const matched = matchModelProfile(raw);
  const rates = resolveCanonicalModelRates(raw, matched, atMs);
  const minCacheableTokens = resolveMinCacheableTokens(matched, raw);
  const minTurnDeltaForFullCache = matched.minTurnDeltaForFullCache ?? 0;
  const parsedMaxOut =
    maxOutputTokens !== null &&
    maxOutputTokens !== undefined &&
    maxOutputTokens !== "" &&
    typeof maxOutputTokens !== "boolean"
      ? Number(maxOutputTokens)
      : NaN;
  const profileReserved =
    Number.isFinite(matched.reservedOutputTokens) &&
    matched.reservedOutputTokens > 0 &&
    matched.reservedOutputTokens < matched.windowTokens * 0.5
      ? Math.round(matched.reservedOutputTokens)
      : 0;
  const reservedOutputTokens =
    Number.isFinite(parsedMaxOut) && parsedMaxOut > 0 && parsedMaxOut < matched.windowTokens * 0.5
      ? Math.round(parsedMaxOut)
      : profileReserved;
  const effectiveInputWindowTokens = Math.max(4096, matched.windowTokens - reservedOutputTokens);
  return {
    id: matched.id,
    windowTokens: matched.windowTokens,
    reservedOutputTokens,
    effectiveInputWindowTokens,
    ttlSec: matched.ttlSec,
    cacheDiscountRate: rates.cacheDiscountRate,
    inputPer1M: rates.inputPer1M,
    minCacheableTokens,
    minTurnDeltaForFullCache,
    cacheWriteMultiplier: rates.cacheWriteMultiplier,
    cacheWrite1hMultiplier: rates.cacheWrite1hMultiplier,
    warnTokens: Math.round(effectiveInputWindowTokens * WARN_WINDOW_RATIO),
    criticalTokens: Math.round(effectiveInputWindowTokens * CRITICAL_WINDOW_RATIO),
    coldCompactTokens: Math.round(effectiveInputWindowTokens * COLD_COMPACT_WINDOW_RATIO),
    delayHotMinTokens: Math.round(effectiveInputWindowTokens * DELAY_HOT_WINDOW_RATIO)
  };
}

/** Compute SessionWarmth temperature & compact delay advice from live cache metrics */
export function computeCacheWarmth({
  currentContextTokens = 0,
  idleSeconds = null,
  ttlSec = DEFAULT_CACHE_TTL_SEC,
  weightedHitRate = 0,
  warnTokens = CONTEXT_WARN_TOKENS,
  criticalTokens = CONTEXT_CRITICAL_TOKENS,
  coldCompactTokens = 60000,
  delayHotMinTokens = 30000,
  minCacheableTokens = MIN_CACHEABLE_CONTEXT_TOKENS,
  compactionCount = 0,
  postCompactRetentionRatio = null,
  loopCritical = false,
  highReasoning = false,
  thinkingCostSharePct = 0,
  effectiveInputWindowTokens = 0,
  highReasoningSoftCompactRatio = HIGH_REASONING_SOFT_COMPACT_RATIO
} = {}) {
  const safeCtx = Number.isFinite(currentContextTokens) && currentContextTokens > 0 ? currentContextTokens : 0;
  const safeTtl = Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : DEFAULT_CACHE_TTL_SEC;
  const safeWarn = Number.isFinite(warnTokens) && warnTokens > 0 ? warnTokens : CONTEXT_WARN_TOKENS;
  const safeCritical =
    Number.isFinite(criticalTokens) && criticalTokens > 0 ? criticalTokens : CONTEXT_CRITICAL_TOKENS;
  const safeColdMin = Number.isFinite(coldCompactTokens) && coldCompactTokens > 0 ? coldCompactTokens : 60000;
  const safeDelayMin = Number.isFinite(delayHotMinTokens) && delayHotMinTokens > 0 ? delayHotMinTokens : 30000;
  const safeMinCacheable =
    Number.isFinite(minCacheableTokens) && minCacheableTokens > 0
      ? minCacheableTokens
      : MIN_CACHEABLE_CONTEXT_TOKENS;
  const safeCompactionCount =
    Number.isFinite(Number(compactionCount)) && Number(compactionCount) > 0
      ? Math.floor(Number(compactionCount))
      : 0;
  const safeRetention =
    postCompactRetentionRatio !== null &&
    postCompactRetentionRatio !== undefined &&
    Number.isFinite(Number(postCompactRetentionRatio))
      ? Number(postCompactRetentionRatio)
      : null;
  const safeThinkingShare =
    Number.isFinite(Number(thinkingCostSharePct)) && Number(thinkingCostSharePct) > 0
      ? Number(thinkingCostSharePct)
      : 0;
  const safeWindow =
    Number.isFinite(Number(effectiveInputWindowTokens)) && Number(effectiveInputWindowTokens) > 0
      ? Number(effectiveInputWindowTokens)
      : 0;
  const safeSoftRatio =
    Number.isFinite(Number(highReasoningSoftCompactRatio)) && Number(highReasoningSoftCompactRatio) > 0
      ? Number(highReasoningSoftCompactRatio)
      : 0;

  let cacheTemperature = "cold";
  if (safeCtx >= safeMinCacheable && Number.isFinite(idleSeconds)) {
    if (idleSeconds < Math.min(60, safeTtl)) cacheTemperature = "hot";
    else if (idleSeconds < safeTtl) cacheTemperature = "warm";
    else cacheTemperature = "cold";
  }

  const softThreshold =
    Boolean(highReasoning) && safeWindow > 0 && safeSoftRatio > 0
      ? Math.round(safeWindow * safeSoftRatio)
      : Infinity;
  const isHighReasoningSoftZone =
    safeCtx >= softThreshold &&
    (cacheTemperature === "cold" || safeThinkingShare >= 60);
  const preferFreshWindow =
    safeCompactionCount >= 2 ||
    (safeRetention !== null && safeRetention >= 0.45 && safeCompactionCount >= 1) ||
    Boolean(loopCritical);

  let compactAdvice = "none";
  if (
    (safeCtx >= safeCritical ||
      (safeCtx >= safeWarn && cacheTemperature === "cold") ||
      isHighReasoningSoftZone) &&
    preferFreshWindow
  ) {
    compactAdvice = "handoff_fresh_window";
  } else if (safeCtx >= safeCritical) {
    compactAdvice = "critical_compact";
  } else if (isHighReasoningSoftZone) {
    compactAdvice = "high_reasoning_purify";
  } else if (cacheTemperature === "cold" && safeCtx >= safeColdMin) {
    compactAdvice = "opportunistic_cold_compact";
  } else if (cacheTemperature !== "cold" && weightedHitRate >= 0.85 && safeCtx >= safeDelayMin) {
    compactAdvice = "delay_hot_cache";
  }

  return { cacheTemperature, compactAdvice };
}

export function roundUsd(value) {
  if (!Number.isFinite(value)) return 0;
  const rounded = Number(value.toFixed(4));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Estimate input-token cost savings percentage using the active model's prompt-cache
 * read discount rate AND optional cache-write surcharge multiplier (e.g. 1.25x for 5m, 2.0x for 1h).
 * Backward compatible with 3-arg calls: estimateCostSavingsPct(cached, uncached, discountRate).
 */
export function estimateCostSavingsPct(
  cachedTokensTotal = 0,
  uncachedInputTokensTotal = 0,
  discountRate = DEFAULT_CACHE_DISCOUNT_RATE,
  cacheCreationTokensTotal = 0,
  writeMultiplier = DEFAULT_CACHE_WRITE_MULTIPLIER
) {
  const safeCached = Number.isFinite(cachedTokensTotal) && cachedTokensTotal > 0 ? cachedTokensTotal : 0;
  const safeUncached = Number.isFinite(uncachedInputTokensTotal) && uncachedInputTokensTotal > 0 ? uncachedInputTokensTotal : 0;
  const safeWrite = Number.isFinite(cacheCreationTokensTotal) && cacheCreationTokensTotal > 0 ? cacheCreationTokensTotal : 0;
  const totalInputAll = safeCached + safeUncached + safeWrite;
  if (totalInputAll <= 0) return 0;
  const rate =
    Number.isFinite(discountRate) && discountRate > 0 && discountRate <= 1
      ? discountRate
      : DEFAULT_CACHE_DISCOUNT_RATE;
  const wMult =
    Number.isFinite(writeMultiplier) && writeMultiplier >= 1
      ? writeMultiplier
      : DEFAULT_CACHE_WRITE_MULTIPLIER;
  const discountedCachedCost = (1 - rate) * safeCached;
  const writeCost = wMult * safeWrite;
  const actualCostEquiv = safeUncached + discountedCachedCost + writeCost;
  const pctVal = Number((((totalInputAll - actualCostEquiv) / totalInputAll) * 100).toFixed(1));
  return Object.is(pctVal, -0) ? 0 : pctVal;
}

/**
 * Event-driven keep-alive ping scheduler shared across 1x and multi-ping policies.
 * A keep-alive timer fires every `pingIntervalSec` seconds of continuous idle time;
 * durations strictly shorter than `pingIntervalSec` never fire a ping (0 pings).
 */
export function scheduleKeepAlivePings(durationSec, { pingIntervalSec = 255, maxPings = 1 } = {}) {
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { rawPings: 0, pings: 0, capped: false };
  }
  const safeInterval = Number.isFinite(pingIntervalSec) && pingIntervalSec > 0 ? Math.floor(pingIntervalSec) : 255;
  const safeMax = Number.isFinite(maxPings) && maxPings >= 0 ? Math.floor(maxPings) : 1;
  if (safeMax === 0 || durationSec < safeInterval) {
    return { rawPings: 0, pings: 0, capped: false };
  }
  const rawPings = Math.floor(durationSec / safeInterval);
  const pings = Math.min(safeMax, rawPings);
  return {
    rawPings,
    pings,
    capped: rawPings > safeMax
  };
}

/**
 * Split a single keep-alive ping's input tokens into discounted cached-read vs full-price
 * uncached tokens, honoring model-specific trailing-window reprocessing (e.g., Gemini 4's
 * 2,050-token minimum turn delta threshold re-processes the trailing 2,050 tokens at 1.0x
 * whenever `pingOverheadTokens < minTurnDeltaForFullCache`).
 */
export function computeKeepalivePingTokenSplit(
  contextTokens = 0,
  { pingOverheadTokens = 16, tailReprocessTokens = null, profile = null } = {}
) {
  const safeCtx = Number.isFinite(contextTokens) && contextTokens > 0 ? Math.floor(contextTokens) : 0;
  const safeOverhead =
    Number.isFinite(pingOverheadTokens) && pingOverheadTokens >= 0 ? Math.floor(pingOverheadTokens) : 16;
  const rawTail =
    tailReprocessTokens !== null && tailReprocessTokens !== undefined && Number.isFinite(Number(tailReprocessTokens))
      ? Math.max(0, Math.floor(Number(tailReprocessTokens)))
      : Math.max(0, Math.floor(Number(profile?.minTurnDeltaForFullCache) || 0));
  const reprocessedTailTokens =
    safeCtx > 0 && rawTail > 0 && safeOverhead < rawTail ? Math.min(safeCtx, rawTail) : 0;
  const cachedReadTokens = Math.max(0, safeCtx - reprocessedTailTokens);
  const uncachedTokens = safeOverhead + reprocessedTailTokens;
  return {
    cachedReadTokens,
    uncachedTokens,
    reprocessedTailTokens
  };
}

export function isHighReasoningModel(model) {
  if (typeof model !== "string") return false;
  const trimmed = model.trim();
  if (!trimmed) return false;
  if (LOW_OR_MEDIUM_EFFORT_RE.test(trimmed)) return false;
  return HIGH_REASONING_MODEL_RE.test(trimmed);
}

/**
 * Resolve exact reference API pricing (USD per 1M tokens) for input, cache read, cache write, and output.
 * Shares the canonical rate table with `resolveModelProfile()`.
 */
export function resolveModelPricing(modelName, atMs = Date.now()) {
  const raw = typeof modelName === "string" ? modelName.trim() : "";
  const ts = Number.isFinite(atMs) ? atMs : Date.now();
  const matched = matchModelProfile(raw);
  const rates = resolveCanonicalModelRates(raw, matched, ts);

  return {
    model: raw || "unknown",
    inputPer1M: rates.inputPer1M,
    cacheReadPer1M: rates.cacheReadPer1M,
    outputPer1M: rates.outputPer1M,
    cacheWriteMultiplier: rates.cacheWriteMultiplier,
    cacheWrite1hMultiplier: rates.cacheWrite1hMultiplier
  };
}

export function computeStepCostUsd(usage, modelName, atMs = Date.now()) {
  const p = resolveModelPricing(modelName, atMs);
  const toNonNegTokens = (val) => {
    const n = Number(val || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const thinkingTokens = toNonNegTokens(usage?.thinkingTokens);
  const visibleOutputTokens = toNonNegTokens(usage?.outputTokens);
  const inputTokens = toNonNegTokens(usage?.inputTokens);
  const cacheReadTokens = toNonNegTokens(usage?.cacheReadTokens);
  const cacheCreationTokens = toNonNegTokens(usage?.cacheCreationTokens);
  const cacheCreation1hTokens = toNonNegTokens(usage?.cacheCreation1hTokens);

  const inputUsd = (inputTokens / 1e6) * p.inputPer1M;
  const cacheReadUsd = (cacheReadTokens / 1e6) * p.cacheReadPer1M;
  const c1h = Math.min(cacheCreationTokens, cacheCreation1hTokens);
  const c5m = Math.max(0, cacheCreationTokens - c1h);
  const cacheWriteUsd =
    (c5m / 1e6) * p.inputPer1M * p.cacheWriteMultiplier +
    (c1h / 1e6) * p.inputPer1M * p.cacheWrite1hMultiplier;
  const thinkingUsd = (thinkingTokens / 1e6) * p.outputPer1M;
  const totalOutputTokens = usage?.outputIncludesThinking
    ? Math.max(visibleOutputTokens, thinkingTokens)
    : visibleOutputTokens + thinkingTokens;
  const outputUsd = (totalOutputTokens / 1e6) * p.outputPer1M;
  const totalUsd = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;
  const cacheSavingsUsd = Math.max(0, (cacheReadTokens / 1e6) * (p.inputPer1M - p.cacheReadPer1M));
  return { totalUsd, thinkingUsd, cacheSavingsUsd, pricing: p };
}
