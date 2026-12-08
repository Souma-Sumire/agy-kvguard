import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getEffectiveConfig } from "../../context/lib/config.js";
import {
  getConversationViaApi,
  isConversationApiUnsupportedBackedOff,
  isConversationServiceConfigured,
  markConversationApiUnsupported,
  resolveConversationApiEndpointKey
} from "../../context/lib/conversation-api.js";
import { ContextModeStore } from "../../context/lib/store.js";
import { isSafeConversationId } from "../../context/lib/cache-analyzer.js";
import {
  WatchdogMonitor,
  isTrajectoryMetadataSubagent,
  lookupConversationSummary,
  readWatchdogLease
} from "../../context/lib/watchdog.js";
import { CdpBridge } from "./cdp-bridge.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIDGET_PATH = path.join(__dirname, "inline-timer.js");
const convProjectCache = new Map();

function runAgentApiAsync(args, { projectId = "", timeoutMs = 12000 } = {}) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  const file = exe || "agentapi";
  const execArgs = exe ? ["agentapi", ...args] : args;
  const env = projectId ? { ...process.env, ANTIGRAVITY_PROJECT_ID: projectId } : process.env;
  return new Promise((resolve, reject) => {
    execFile(file, execArgs, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env }, (err, stdout) => {
      if (err) return reject(err);
      const trimmed = String(stdout || "").trim();
      if (!trimmed) return resolve({});
      try {
        resolve(JSON.parse(trimmed));
      } catch {
        resolve({ raw: trimmed });
      }
    });
  });
}

async function sendSidecarKeepaliveMessage(store, conversationId, message) {
  if (!isSafeConversationId(conversationId) || /^-/.test(conversationId) || conversationId === "__unbound__") {
    return { ok: false, error: "invalid_conversation_id" };
  }
  const cleanMsg = String(message || "").trim();
  if (!cleanMsg) return { ok: false, error: "empty_message" };

  const lease = store ? readWatchdogLease(store, conversationId) : null;
  if (lease?.isSubagent) return { ok: false, skippedSubagent: true, error: "subagent_keepalive_suppressed" };
  const summary = store ? lookupConversationSummary(store, conversationId) : null;
  if (summary?.isSubagent) return { ok: false, skippedSubagent: true, error: "subagent_keepalive_suppressed" };

  let projectId = convProjectCache.get(conversationId) || "";
  const shouldTryApi = isConversationServiceConfigured(process.env);
  const endpointKey = shouldTryApi ? resolveConversationApiEndpointKey({}) : null;
  if (shouldTryApi && !isConversationApiUnsupportedBackedOff(endpointKey)) {
    try {
      const apiRes = await getConversationViaApi(conversationId, {});
      if (apiRes?.unsupported) markConversationApiUnsupported(endpointKey);
      if (apiRes?.ok && apiRes.found) {
        if (apiRes.isSubagent) return { ok: false, skippedSubagent: true, error: "subagent_keepalive_suppressed" };
        if (apiRes.archived) return { ok: false, skippedArchived: true, error: "archived_conversation_keepalive_suppressed" };
        if (apiRes.isRunning || apiRes.isCancelling) return { ok: false, skippedActiveRun: true, error: "active_run_keepalive_suppressed" };
        if (typeof apiRes.projectId === "string" && apiRes.projectId.trim()) {
          projectId = apiRes.projectId.trim();
          convProjectCache.set(conversationId, projectId);
        }
      }
    } catch {}
  }

  if (!projectId) {
    try {
      const metaRes = await runAgentApiAsync(["get-conversation-metadata", conversationId], { timeoutMs: 8000 });
      const metaEvent = metaRes?.response?.conversationMetadata || metaRes?.response?.conversation_metadata;
      const metaObj = metaEvent?.metadata && typeof metaEvent.metadata === "object" ? metaEvent.metadata : metaEvent || {};
      if (isTrajectoryMetadataSubagent(conversationId, metaEvent || metaObj)) {
        return { ok: false, skippedSubagent: true, error: "subagent_keepalive_suppressed" };
      }
      const resolvedId = metaObj.projectId || metaObj.project_id || "";
      if (typeof resolvedId === "string" && resolvedId.trim()) {
        projectId = resolvedId.trim();
        convProjectCache.set(conversationId, projectId);
      }
    } catch {}
  }

  if (!projectId) projectId = process.env.ANTIGRAVITY_PROJECT_ID || "";
  try {
    const res = await runAgentApiAsync(["send-message", conversationId, cleanMsg], { projectId, timeoutMs: 12000 });
    if (res && res.error) return { ok: false, error: String(res.error) };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err || "send_message_failed") };
  }
}

export function startCacheTimerSidecar() {
  const cfg = getEffectiveConfig();
  const dbPath = cfg.dbPath || path.join(os.homedir(), ".agy-kvguard", "context.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const store = new ContextModeStore({ dbPath, maxBusyRetries: 4, maxRetryDeadlineMs: 800 });

  let bridge = null;
  const monitor = new WatchdogMonitor({
    getStore: () => store,
    getConfig: () => getEffectiveConfig(),
    keepaliveSendFn: ({ conversationId, message }) => sendSidecarKeepaliveMessage(store, conversationId, message),
    onStateChange: () => bridge?.broadcastPush({ type: "refresh" })
  });
  monitor.start();

  const widgetSource = fs.readFileSync(WIDGET_PATH, "utf8");

  async function handleRequest(type, input) {
    const convId = typeof input?.conversationId === "string" && isSafeConversationId(input.conversationId)
      ? input.conversationId
      : "";

    if (type === "state") {
      if (!convId) {
        return {
          ok: true,
          conversationId: "",
          hasTiming: false,
          remainingSec: 0,
          effectiveTtlSec: 300,
          contextTokens: 0,
          model: "",
          keepalive: {
            supported: false,
            enabled: false,
            usedCount: 0,
            maxCount: 0,
            inFlight: false,
            pendingAck: false
          }
        };
      }
      const status = monitor.getStatus({
        conversationId: convId,
        scope: "conversation",
        refresh: true,
        includeRichRescue: false
      });
      const ka = status?.ttlKeepalive || {};
      const rem = Number(ka.remainingSec);
      const ttl = Number(ka.effectiveTtlSec);
      const hasTiming = Boolean(ka.hasLease && Number.isFinite(rem) && Number.isFinite(ttl) && ttl > 0);
      return {
        ok: true,
        conversationId: ka.conversationId || convId || "",
        hasTiming,
        remainingSec: hasTiming ? Math.max(0, Math.floor(rem)) : 0,
        effectiveTtlSec: hasTiming ? Math.floor(ttl) : 300,
        contextTokens: Number(status?.current?.contextTokens || 0),
        model: String(status?.current?.model || ""),
        keepalive: {
          supported: Boolean(ka.supported),
          enabled: Boolean(ka.enabled),
          usedCount: Math.max(0, Math.floor(Number(ka.usedCount) || 0)),
          maxCount: Math.max(0, Math.floor(Number(ka.maxCount) || 0)),
          inFlight: Boolean(ka.inFlight),
          pendingAck: Boolean(ka.pendingAck)
        }
      };
    }

    if (type === "toggleKeepalive") {
      const targetId = convId || monitor.getStatus({ refresh: false })?.ttlKeepalive?.conversationId || "";
      if (!targetId) return { ok: false, error: "no_conversation" };
      const next = Boolean(input?.enabled);
      store.setTtlKeepaliveEnabled(next, targetId);
      if (next && store.getTtlKeepaliveMaxCount(targetId) === 0) {
        store.setTtlKeepaliveMaxCount(6, targetId);
      }
      return { ok: true, enabled: store.isTtlKeepaliveEnabled(targetId) };
    }

    if (type === "setMaxKeepalive") {
      const targetId = convId || monitor.getStatus({ refresh: false })?.ttlKeepalive?.conversationId || "";
      if (!targetId) return { ok: false, error: "no_conversation" };
      const nextMax = store.setTtlKeepaliveMaxCount(input?.maxCount, targetId);
      return { ok: true, maxCount: nextMax };
    }

    if (type === "manualWarm") {
      const targetId = convId || monitor.getStatus({ refresh: false })?.ttlKeepalive?.conversationId || "";
      if (!targetId) return { ok: false, error: "no_conversation" };
      const uiLang = typeof store.getUiLang === "function" ? store.getUiLang() : "zh";
      return monitor.triggerManualKeepalive(targetId, { uiLang });
    }

    return { ok: false, error: "unknown_request" };
  }

  bridge = new CdpBridge({
    widgetSource,
    onRequest: handleRequest
  });
  bridge.start();

  const shutdown = () => {
    bridge.stop();
    try {
      monitor.stop();
    } catch {}
    try {
      store.close();
    } catch {}
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return { store, monitor, bridge, shutdown };
}

const __selfPath = path.resolve(fileURLToPath(import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === __selfPath) {
  startCacheTimerSidecar();
}
