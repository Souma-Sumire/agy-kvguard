#!/usr/bin/env node
/**
 * Fast-path PreInvocation hook for agy-kvguard:
 *  - Injects bounded post-compact recovery anchors once after compaction.
 *  - Emits zero-prefix-pollution UI-only alerts when crossing context watermarks.
 *  - Syncs latest contextTokens into the per-conversation KV-cache lease.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  enableVersionedCompileCache,
  isSameFilePath,
  parseHookPayload,
  readStdin,
  resolveDirectConversationId,
  suppressSqliteExperimentalWarning
} from "./compile-cache.mjs";
import { getEffectiveConfig } from "../context/lib/config.js";

suppressSqliteExperimentalWarning();
const __filename = fileURLToPath(import.meta.url);

function formatK(n) {
  const v = Number(n || 0);
  return v >= 1000 ? `${(v / 1000).toFixed(1)}K` : String(Math.round(v));
}

export function buildPostCompactAnchorText(anchors = {}) {
  const lines = ["[agy-kvguard post-compact anchor]"];
  if (Array.isArray(anchors.userConstraints) && anchors.userConstraints.length > 0) {
    lines.push("Constraints:");
    for (const c of anchors.userConstraints) lines.push(`- ${c}`);
  }
  if (Array.isArray(anchors.openTasks) && anchors.openTasks.length > 0) {
    lines.push("Open tasks:");
    for (const t of anchors.openTasks) lines.push(`- ${t}`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

export function evaluateCacheAlerts(diag, { prevWatermark = "ok", uiLang = "zh" } = {}) {
  if (!diag || diag.turnsWithUsage === 0) return [];
  const isZh = uiLang !== "en";
  const hitPct = Math.round((diag.weightedHitRate || 0) * 100);

  if (diag.watermark === "critical" && prevWatermark !== "critical") {
    return [
      isZh
        ? `当前上下文已达 **${formatK(diag.currentContextTokens)} tokens**（告急水位，缓存命中率 ${hitPct}%）。建议阶段收尾后执行 \`/compact\` 并调用 \`ctx_resume\`。`
        : `Context reached **${formatK(diag.currentContextTokens)} tokens** (critical watermark, cache hit ${hitPct}%). Consider \`/compact\` then \`ctx_resume\`.`
    ];
  }
  if (diag.watermark === "warn" && prevWatermark !== "warn" && prevWatermark !== "critical") {
    return [
      isZh
        ? `当前上下文已达 **${formatK(diag.currentContextTokens)} tokens**（偏高水位，缓存命中率 ${hitPct}%），注意控制大输出与冗余读盘。`
        : `Context reached **${formatK(diag.currentContextTokens)} tokens** (high watermark, cache hit ${hitPct}%). Keep outputs concise.`
    ];
  }
  return [];
}

async function main() {
  const raw = await readStdin(1500);
  const payload = parseHookPayload(raw);
  const convId = resolveDirectConversationId(payload);
  if (!convId || convId === "default") {
    process.stdout.write("{}\n");
    return;
  }

  const cfg = getEffectiveConfig();
  const { findTranscriptForConversation, readTranscriptTail, analyzeTranscriptCache } = await import(
    "../context/lib/cache-analyzer.js"
  );
  const transcriptPath = findTranscriptForConversation(convId);
  if (!transcriptPath) {
    process.stdout.write("{}\n");
    return;
  }

  const steps = readTranscriptTail(transcriptPath, 131072);
  if (!steps.length) {
    process.stdout.write("{}\n");
    return;
  }

  const diag = analyzeTranscriptCache(steps);
  const injectSteps = [];

  const dbPath = cfg.dbPath || path.join(os.homedir(), ".agy-kvguard", "context.db");
  const dbExists = fs.existsSync(dbPath);
  let store = null;
  try {
    if (dbExists) {
      const { ContextModeStore } = await import("../context/lib/store.js");
      store = new ContextModeStore({ dbPath, hookMode: true });
    }

    // 1. Post-compact anchor injection (at most once per compaction episode)
    if (diag.compactionEpisodeKey && !diag.ctxResumeCalledAfterCompact) {
      const anchorKey = `compact_anchor_injected:${convId}`;
      const prevEpisode = store ? store.getTimedMeta?.(anchorKey, "") : "";
      if (prevEpisode !== diag.compactionEpisodeKey) {
        const { extractSessionRecoveryAnchors } = await import("../context/lib/handoff.js");
        const anchors = extractSessionRecoveryAnchors(convId);
        const anchorText = buildPostCompactAnchorText(anchors);
        if (anchorText) {
          injectSteps.push({ systemMessage: { systemMessage: anchorText } });
          store?.setTimedMeta?.(anchorKey, diag.compactionEpisodeKey);
        }
      }
    }

    // 2. Zero-prefix-pollution UI-only cache watermark alert
    if (cfg.cacheAlerts !== false) {
      const wmKey = `cache_alert_wm:${convId}`;
      const prevWm = store ? store.getTimedMeta?.(wmKey, "ok") : "ok";
      const uiLang = store?.getUiLang?.() || cfg.uiLang || "zh";
      const alerts = evaluateCacheAlerts(diag, { prevWatermark: prevWm, uiLang });
      if (alerts.length > 0) {
        injectSteps.push({
          systemMessage: {
            systemMessage: "",
            metadata: { user_markdown: alerts.join("\n") }
          }
        });
        store?.setTimedMeta?.(wmKey, diag.watermark);
      }
    }

    // 3. Keep KV-cache lease contextTokens fresh for the inline cache-timer widget
    if (store && diag.currentContextTokens > 0) {
      const { recordHookLeaseTransition, WATCHDOG_PHASES } = await import("../context/lib/watchdog-lease-core.js");
      recordHookLeaseTransition(store, convId, {
        phase: WATCHDOG_PHASES.LLM,
        contextTokens: diag.currentContextTokens,
        model: diag.currentModel || undefined
      });
    }
  } catch {
    // Fail-open
  } finally {
    try { store?.close(); } catch {}
  }

  process.stdout.write(JSON.stringify(injectSteps.length ? { injectSteps } : {}) + "\n");
}

const isDirectRun = Boolean(process.argv[1] && isSameFilePath(process.argv[1], __filename));
if (isDirectRun) {
  try { enableVersionedCompileCache(); } catch {}
  main().catch(() => process.stdout.write("{}\n"));
}
