/**
 * Event-driven KV-cache TTL & keepalive monitor for the cache-timer sidecar.
 * Avoids polling intervals: watches the SQLite DB directory for lease/config updates
 * and schedules a single precision one-shot timer only when auto-keepalive is enabled.
 */
import fs from "node:fs";
import path from "node:path";
import { getEffectiveConfig } from "./config.js";
import {
  analyzeTranscriptCache,
  findPreferredTranscriptForConversation,
  readTranscriptTail
} from "./cache-analyzer.js";
import { DEFAULT_CACHE_TTL_SEC, resolveModelProfile } from "./cache/profiles.js";
import {
  INELIGIBLE_KEEPALIVE_STOP_REASON_RE,
  MANUAL_KEEPALIVE_COOLDOWN_MS,
  buildManualKeepaliveMessage,
  computeEffectiveKeepaliveMinRemainSec,
  computeLeaseTtlTiming,
  isKeepalivePendingAckActive
} from "./watchdog-keepalive.js";
import {
  isTrajectoryMetadataSubagent,
  lookupConversationSummary,
  readWatchdogLease
} from "./watchdog-lease.js";

export { isTrajectoryMetadataSubagent, lookupConversationSummary, readWatchdogLease };

const WATCHDOG_LEASE_PREFIX = "watchdog:lease:";
const DEFAULT_KEEPALIVE_TRIGGER_LEAD_SEC = 45;
const DEFAULT_KEEPALIVE_MIN_REMAIN_SEC = 10;

function buildAutoKeepaliveMessage(uiLang = "zh") {
  return uiLang === "zh"
    ? "[agy-kvguard TTL保活 自动] 仅回复 OK 以保持上下文缓存热度，请勿调用任何工具或修改任何内容。"
    : "[agy-kvguard TTL Keepalive Auto] Reply OK only to keep the prompt cache warm. Do not call any tools or modify any files.";
}

function resolveEffectiveTtlSec(store, lease) {
  const model = String(lease?.model || lease?.lastModel || "").trim();
  if (store && typeof store.getModelTtlCalibration === "function" && model) {
    try {
      const cal = store.getModelTtlCalibration(model);
      if (cal && Number.isFinite(cal.effectiveTtlSec) && cal.effectiveTtlSec > 0) {
        return Math.floor(cal.effectiveTtlSec);
      }
    } catch {}
  }
  const profile = resolveModelProfile(model);
  return Math.max(60, Math.floor(Number(profile?.ttlSec || DEFAULT_CACHE_TTL_SEC || 300)));
}

function isConversationKeepaliveSupported(lease, cfg) {
  if (!lease) return false;
  if (lease.isSubagent) return false;
  if (cfg?.ttlKeepalive === false) return false;
  if (lease.stopReason && INELIGIBLE_KEEPALIVE_STOP_REASON_RE.test(String(lease.stopReason))) {
    return false;
  }
  return true;
}

export class WatchdogMonitor {
  constructor({ getStore, getConfig, keepaliveSendFn, onStateChange } = {}) {
    this._getStore = typeof getStore === "function" ? getStore : () => null;
    this._getConfig = typeof getConfig === "function" ? getConfig : () => getEffectiveConfig();
    this._keepaliveSendFn = typeof keepaliveSendFn === "function" ? keepaliveSendFn : null;
    this._onStateChange = typeof onStateChange === "function" ? onStateChange : null;
    this._watcher = null;
    this._keepaliveTimer = null;
    this._keepaliveTarget = null;
    this._inFlight = new Set();
    this._lastManualTs = new Map();
    this._started = false;
    this._notifyScheduled = false;
    this._lastActiveConvId = "";
    this._transcriptCache = new Map();
  }

  start() {
    if (this._started) return;
    this._started = true;
    const store = this._getStore();
    const dbDir = store?.dbPath ? path.dirname(store.dbPath) : null;
    const dbBase = store?.dbPath ? path.basename(store.dbPath) : "";
    if (dbDir) {
      try {
        this._watcher = fs.watch(dbDir, { persistent: false }, (_event, filename) => {
          if (filename && dbBase && !String(filename).startsWith(dbBase)) return;
          this._scheduleReactiveSync();
        });
        this._watcher.on?.("error", () => {});
      } catch {}
    }
    this._armNextKeepalive();
  }

  stop() {
    this._started = false;
    if (this._watcher) {
      try { this._watcher.close(); } catch {}
      this._watcher = null;
    }
    if (this._keepaliveTimer) {
      clearTimeout(this._keepaliveTimer);
      this._keepaliveTimer = null;
      this._keepaliveTarget = null;
    }
  }

  _scheduleReactiveSync() {
    if (!this._started || this._notifyScheduled) return;
    this._notifyScheduled = true;
    queueMicrotask(() => {
      this._notifyScheduled = false;
      if (!this._started) return;
      this._armNextKeepalive();
      if (this._onStateChange) {
        try { this._onStateChange(); } catch {}
      }
    });
  }

  _listLeases(store) {
    if (!store || typeof store.listMetaByPrefix !== "function") return [];
    const rows = store.listMetaByPrefix(WATCHDOG_LEASE_PREFIX);
    const leases = [];
    for (const row of rows) {
      const convId = String(row.key || "").slice(WATCHDOG_LEASE_PREFIX.length);
      if (!convId) continue;
      try {
        const parsed = JSON.parse(row.value);
        if (parsed && typeof parsed === "object") {
          leases.push({ conversationId: convId, lease: parsed });
        }
      } catch {}
    }
    return leases;
  }

  _pickLatestConversationId(store) {
    const leases = this._listLeases(store);
    let bestId = this._lastActiveConvId || "";
    let bestTs = 0;
    for (const { conversationId, lease } of leases) {
      if (lease.isSubagent) continue;
      const ts = Number(lease.updatedTs || lease.idleAnchorTs || lease.phaseChangedTs || 0);
      if (ts > bestTs) {
        bestTs = ts;
        bestId = conversationId;
      }
    }
    return bestId;
  }

  _armNextKeepalive() {
    if (this._keepaliveTimer) {
      clearTimeout(this._keepaliveTimer);
      this._keepaliveTimer = null;
      this._keepaliveTarget = null;
    }
    if (!this._started || !this._keepaliveSendFn) return;
    const store = this._getStore();
    if (!store) return;
    const cfg = this._getConfig() || {};
    const now = Date.now();

    let soonest = null;
    for (const { conversationId, lease } of this._listLeases(store)) {
      if (!isConversationKeepaliveSupported(lease, cfg)) continue;
      if (!store.isTtlKeepaliveEnabled?.(conversationId)) continue;
      if (this._inFlight.has(conversationId)) continue;
      if (lease.phase === "running" || lease.phase === "tool") continue;

      const maxCount = Math.max(0, Math.floor(Number(store.getTtlKeepaliveMaxCount?.(conversationId) || 0)));
      const kaState = store.getTtlKeepaliveState?.(conversationId) || {};
      const usedCount = Math.max(0, Math.floor(Number(kaState.usedCount || 0)));
      if (maxCount > 0 && usedCount >= maxCount) continue;
      if (isKeepalivePendingAckActive(kaState, now)) continue;

      const ttlSec = resolveEffectiveTtlSec(store, lease);
      const timing = computeLeaseTtlTiming(lease, { effectiveTtlSec: ttlSec, nowWallMs: now });
      if (!timing.valid || timing.remSec <= 0) continue;

      const leadSec = Math.min(Math.floor(ttlSec * 0.4), DEFAULT_KEEPALIVE_TRIGGER_LEAD_SEC);
      const minRemain = computeEffectiveKeepaliveMinRemainSec(
        DEFAULT_KEEPALIVE_MIN_REMAIN_SEC,
        Math.ceil((Number(store.getTtlKeepaliveDeliveryMs?.() || 0)) / 1000),
        leadSec
      );
      if (timing.remSec < minRemain) continue;

      const fireAtMs = timing.estimatedExpireTs - leadSec * 1000;
      const delayMs = Math.max(0, fireAtMs - now);
      if (!soonest || delayMs < soonest.delayMs) {
        soonest = { conversationId, delayMs };
      }
    }

    if (!soonest) return;
    this._keepaliveTarget = soonest.conversationId;
    this._keepaliveTimer = setTimeout(() => {
      this._keepaliveTimer = null;
      const convId = this._keepaliveTarget;
      this._keepaliveTarget = null;
      if (convId) void this._executeAutoKeepalive(convId);
    }, soonest.delayMs);
    this._keepaliveTimer.unref?.();
  }

  async _executeAutoKeepalive(conversationId) {
    if (!this._keepaliveSendFn || this._inFlight.has(conversationId)) return;
    const store = this._getStore();
    if (!store || !store.isTtlKeepaliveEnabled?.(conversationId)) return;
    const uiLang = typeof store.getUiLang === "function" ? store.getUiLang() : "zh";
    await this._sendKeepalive(conversationId, buildAutoKeepaliveMessage(uiLang), { manual: false });
    this._armNextKeepalive();
  }

  async _sendKeepalive(conversationId, message, { manual = false } = {}) {
    if (!this._keepaliveSendFn) return { ok: false, error: "keepalive_unavailable" };
    if (this._inFlight.has(conversationId)) return { ok: false, error: "in_flight" };
    const store = this._getStore();
    this._inFlight.add(conversationId);
    const t0 = Date.now();
    try {
      const res = await this._keepaliveSendFn({ conversationId, message, manual });
      if (res?.ok && store) {
        const prev = store.getTtlKeepaliveState?.(conversationId) || {};
        store.setTtlKeepaliveState?.(conversationId, {
          ...prev,
          usedCount: manual ? Number(prev.usedCount || 0) : Number(prev.usedCount || 0) + 1,
          lastSentTs: Date.now(),
          pendingAck: true
        });
        store.recordTtlKeepaliveDeliveryMs?.(Date.now() - t0);
        if (this._onStateChange) {
          try { this._onStateChange(); } catch {}
        }
      }
      return res || { ok: false, error: "send_failed" };
    } catch (err) {
      return { ok: false, error: String(err?.message || err || "send_failed") };
    } finally {
      this._inFlight.delete(conversationId);
    }
  }

  async triggerManualKeepalive(conversationId, { uiLang = "zh" } = {}) {
    if (!conversationId) return { ok: false, error: "no_conversation" };
    const last = this._lastManualTs.get(conversationId) || 0;
    if (Date.now() - last < MANUAL_KEEPALIVE_COOLDOWN_MS) {
      return { ok: false, error: "cooldown" };
    }
    this._lastManualTs.set(conversationId, Date.now());
    const res = await this._sendKeepalive(conversationId, buildManualKeepaliveMessage(uiLang), { manual: true });
    this._armNextKeepalive();
    return res;
  }

  _readTranscriptFallback(conversationId) {
    if (!conversationId) return null;
    const txPath = findPreferredTranscriptForConversation(conversationId);
    if (!txPath) return null;
    let stat;
    try {
      stat = fs.statSync(txPath);
      if (!stat.isFile() || stat.size <= 0) return null;
    } catch {
      return null;
    }
    const sig = `${txPath}:${Math.round(stat.mtimeMs)}:${stat.size}`;
    const cached = this._transcriptCache.get(conversationId);
    if (cached && cached.sig === sig) return cached.data;

    const steps = readTranscriptTail(txPath, 131072);
    const diag = analyzeTranscriptCache(steps);
    const data = {
      contextTokens: Number(diag.currentContextTokens || 0),
      lastActivityTs: Number(diag.lastPlannerAt || 0) || Math.floor(stat.mtimeMs),
      model: String(diag.currentModel || "")
    };
    if (this._transcriptCache.size >= 64) {
      const oldest = this._transcriptCache.keys().next().value;
      if (oldest !== undefined) this._transcriptCache.delete(oldest);
    }
    this._transcriptCache.set(conversationId, { sig, data });
    return data;
  }

  getStatus({ conversationId = "" } = {}) {
    const store = this._getStore();
    const cfg = this._getConfig() || {};
    const targetId = conversationId || (store ? this._pickLatestConversationId(store) : "");
    if (targetId) this._lastActiveConvId = targetId;

    const lease = store && targetId ? readWatchdogLease(store, targetId) : null;
    const now = Date.now();
    let contextTokens = Number(lease?.contextTokens || lease?.lastContextTokens || 0);
    let model = String(lease?.model || lease?.lastModel || "").trim();
    let effectiveTtlSec = resolveEffectiveTtlSec(store, lease);
    let timing = lease ? computeLeaseTtlTiming(lease, { effectiveTtlSec, nowWallMs: now }) : { valid: false };

    // 历史旧会话可能无 lease 或缺少 contextTokens，按需从 transcript 尾部回退补齐
    if (targetId && (!timing.valid || contextTokens <= 0 || !model)) {
      const fallback = this._readTranscriptFallback(targetId);
      if (fallback) {
        if (!model && fallback.model) {
          model = fallback.model;
        }
        if (fallback.model && !lease?.model && !lease?.lastModel) {
          effectiveTtlSec = resolveEffectiveTtlSec(store, { model: fallback.model });
        }
        if (contextTokens <= 0 && fallback.contextTokens > 0) {
          contextTokens = fallback.contextTokens;
        }
        if (!timing.valid && fallback.lastActivityTs > 0 && fallback.contextTokens > 0) {
          timing = computeLeaseTtlTiming({ idleAnchorTs: fallback.lastActivityTs }, { effectiveTtlSec, nowWallMs: now });
        }
      }
    }

    const kaState = store && targetId ? store.getTtlKeepaliveState?.(targetId) || {} : {};
    const supported = isConversationKeepaliveSupported(lease, cfg);
    const enabled = Boolean(store && targetId && store.isTtlKeepaliveEnabled?.(targetId));
    const maxCount = store && targetId ? Math.max(0, Math.floor(Number(store.getTtlKeepaliveMaxCount?.(targetId) || 0))) : 0;

    return {
      current: {
        conversationId: targetId,
        contextTokens,
        model
      },
      ttlKeepalive: {
        conversationId: targetId,
        hasLease: Boolean(timing.valid),
        remainingSec: timing.valid ? Math.max(0, timing.remSec) : 0,
        effectiveTtlSec,
        supported,
        enabled,
        usedCount: Math.max(0, Math.floor(Number(kaState.usedCount || 0))),
        maxCount,
        inFlight: this._inFlight.has(targetId),
        pendingAck: isKeepalivePendingAckActive(kaState, now)
      }
    };
  }
}
