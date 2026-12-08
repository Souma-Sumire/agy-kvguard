/**
 * Lightweight, cached configuration loader for agy-kvguard.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_DEFAULTS = Object.freeze({
  dbPath: "",
  defaultCwd: "",
  uiLang: "zh",
  cutoffBytes: 40 * 1024,
  maxLineRange: 800,
  execTimeoutMs: 30000,
  memoryRetentionDays: 30,
  maxSearchLimit: 20,
  cliFilter: true,
  readDedup: true,
  repoHubs: true,
  stablePrefixOnly: false,
  subagentIncludeGit: false,
  cacheAlerts: true,
  ttlKeepalive: true,
  ttlKeepaliveMaxCount: 6,
  ttlKeepaliveMinContextPct: 15,
  ttlKeepaliveIntervalSec: 240,
  ttlDesktopNotify: false,
  stallWatchdog: true,
  watchdogPollMs: 5000,
  watchdogDesktopNotify: false,
  toolLoading: "auto",
  popoutBrowser: "auto",
  popoutBrowserPath: "",
  remoteNotifyChannel: "none",
  remoteNotifyEvents: Object.freeze([])
});

let statCount = 0;
let fileCache = { path: "", mtimeMs: -1, data: {} };
let snapshotOverride = null;

export function getConfigStatCount() {
  return statCount;
}

export function getConfigPath(env = process.env) {
  const custom = env.AGY_KVGUARD_CONFIG_PATH || env.AGY_KVGUARD_CONFIG;
  if (typeof custom === "string" && custom.trim()) return path.resolve(custom.trim());
  return path.join(os.homedir(), ".agy-kvguard", "config.json");
}

export function parseUiLang(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "en" || s.startsWith("en-") || s.startsWith("en_")) return "en";
  if (s === "zh" || s.startsWith("zh-") || s.startsWith("zh_")) return "zh";
  return "zh";
}

export function parsePopoutBrowser(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return ["auto", "chrome", "edge", "brave", "firefox", "default"].includes(s) ? s : "auto";
}

export function parsePopoutBrowserPath(raw) {
  return typeof raw === "string" ? raw.trim() : "";
}

export function parseToolLoading(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return ["auto", "eager", "lazy"].includes(s) ? s : "auto";
}

export function parseRemoteNotifyChannel(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return ["none", "webhook", "ntfy", "bark", "feishu", "slack", "telegram"].includes(s) ? s : "none";
}

export function parseRemoteNotifyEvents(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => String(x || "").trim()).filter(Boolean);
}

export function loadConfigFile(configPath = getConfigPath()) {
  try {
    statCount++;
    const st = fs.statSync(configPath);
    if (fileCache.path === configPath && fileCache.mtimeMs === st.mtimeMs) {
      return fileCache.data;
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    fileCache = { path: configPath, mtimeMs: st.mtimeMs, data };
    return data;
  } catch {
    return {};
  }
}

export function resetConfigCache() {
  fileCache = { path: "", mtimeMs: -1, data: {} };
  snapshotOverride = null;
}

export function withConfigSnapshot(optionsOrFn, maybeFn) {
  const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
  const opts = typeof optionsOrFn === "function" ? {} : optionsOrFn || {};
  const prev = snapshotOverride;
  snapshotOverride = getConfigSnapshot(opts);
  try {
    return fn(snapshotOverride);
  } finally {
    snapshotOverride = prev;
  }
}

function parseBoolEnv(v) {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "on") return true;
  if (s === "0" || s === "false" || s === "no" || s === "off") return false;
  return undefined;
}

function parseIntClamped(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function getConfigSnapshot(options = {}) {
  if (snapshotOverride && !options.fresh) return snapshotOverride;
  const env = options.env || process.env;
  const configPath = options.configPath || getConfigPath(env);
  const fileCfg = loadConfigFile(configPath);
  const sources = {};
  const effective = { ...CONFIG_DEFAULTS };

  const pick = (key, envVal, fileVal) => {
    if (envVal !== undefined) {
      effective[key] = envVal;
      sources[key] = "env";
    } else if (fileVal !== undefined) {
      effective[key] = fileVal;
      sources[key] = "file";
    } else {
      sources[key] = "default";
    }
  };

  pick("dbPath", env.AGY_KVGUARD_DB_PATH?.trim() || undefined, typeof fileCfg.dbPath === "string" ? fileCfg.dbPath.trim() : undefined);
  pick("defaultCwd", env.AGY_KVGUARD_DEFAULT_CWD?.trim() || undefined, typeof fileCfg.defaultCwd === "string" ? fileCfg.defaultCwd.trim() : undefined);
  pick("uiLang", env.AGY_KVGUARD_UI_LANG ? parseUiLang(env.AGY_KVGUARD_UI_LANG) : undefined, fileCfg.uiLang ? parseUiLang(fileCfg.uiLang) : undefined);
  pick("cutoffBytes", parseIntClamped(env.AGY_KVGUARD_CUTOFF_BYTES, 4096, 1024 * 1024), parseIntClamped(fileCfg.cutoffBytes, 4096, 1024 * 1024));
  pick("maxLineRange", parseIntClamped(env.AGY_KVGUARD_MAX_LINE_RANGE, 50, 5000), parseIntClamped(fileCfg.maxLineRange, 50, 5000));
  pick("cliFilter", parseBoolEnv(env.AGY_KVGUARD_CLI_FILTER), typeof fileCfg.cliFilter === "boolean" ? fileCfg.cliFilter : undefined);
  pick("readDedup", parseBoolEnv(env.AGY_KVGUARD_READ_DEDUP), typeof fileCfg.readDedup === "boolean" ? fileCfg.readDedup : undefined);
  pick("repoHubs", parseBoolEnv(env.AGY_KVGUARD_REPO_HUBS), typeof fileCfg.repoHubs === "boolean" ? fileCfg.repoHubs : undefined);
  pick("stablePrefixOnly", parseBoolEnv(env.AGY_KVGUARD_STABLE_PREFIX_ONLY), typeof fileCfg.stablePrefixOnly === "boolean" ? fileCfg.stablePrefixOnly : undefined);
  pick("cacheAlerts", parseBoolEnv(env.AGY_KVGUARD_CACHE_ALERTS), typeof fileCfg.cacheAlerts === "boolean" ? fileCfg.cacheAlerts : undefined);
  pick("ttlKeepalive", parseBoolEnv(env.AGY_KVGUARD_TTL_KEEPALIVE), typeof fileCfg.ttlKeepalive === "boolean" ? fileCfg.ttlKeepalive : undefined);
  pick("ttlKeepaliveMaxCount", parseIntClamped(env.AGY_KVGUARD_TTL_KEEPALIVE_MAX, 0, 50), parseIntClamped(fileCfg.ttlKeepaliveMaxCount, 0, 50));
  pick("stallWatchdog", parseBoolEnv(env.AGY_KVGUARD_STALL_WATCHDOG), typeof fileCfg.stallWatchdog === "boolean" ? fileCfg.stallWatchdog : undefined);

  return { configPath, values: effective, effective, sources, fileConfig: fileCfg };
}

export function getEffectiveConfig(options = {}) {
  return getConfigSnapshot(options).effective;
}

export function formatEffectiveConfigLines(snapshot = getConfigSnapshot()) {
  const eff = snapshot?.effective || CONFIG_DEFAULTS;
  return [
    `configPath: ${snapshot?.configPath || getConfigPath()}`,
    `dbPath: ${eff.dbPath || "(default)"}`,
    `cutoffBytes: ${eff.cutoffBytes}`,
    `cliFilter: ${eff.cliFilter}`,
    `readDedup: ${eff.readDedup}`,
    `ttlKeepalive: ${eff.ttlKeepalive} (max=${eff.ttlKeepaliveMaxCount})`
  ];
}
