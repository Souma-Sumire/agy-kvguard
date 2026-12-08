/**
 * Lightweight hook bootstrap: native Node compile cache + stdin/session helpers.
 */
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";

export const DEFAULT_COMPILE_CACHE_KEEP_RECENT = 1;
export const DEFAULT_MAX_COMPILE_CACHE_FILES = 250;

let warningSuppressed = false;
export function suppressSqliteExperimentalWarning() {
  if (warningSuppressed) return;
  warningSuppressed = true;
  const origEmit = process.emit;
  process.emit = function (event, data, ...args) {
    if (
      event === "warning" &&
      data &&
      data.name === "ExperimentalWarning" &&
      String(data.message || "").includes("SQLite")
    ) {
      return false;
    }
    return origEmit.call(this, event, data, ...args);
  };
}

export function sanitizeCacheTag(raw) {
  return String(raw || "default").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 64) || "default";
}

export function pruneStaleCompileCaches() {
  return 0;
}

export function enableVersionedCompileCache(options = {}) {
  if (process.env.AGY_KVGUARD_DISABLE_COMPILE_CACHE === "1") return null;
  if (typeof module.enableCompileCache !== "function") return null;
  try {
    const customDir = process.env.AGY_KVGUARD_COMPILE_CACHE_DIR;
    const tag = sanitizeCacheTag(options.version || "v1");
    const dir = customDir || path.join(os.tmpdir(), "agy-kvguard-cc", tag);
    fs.mkdirSync(dir, { recursive: true });
    return module.enableCompileCache(dir);
  } catch {
    return null;
  }
}

export function readStdin(timeoutMs = 1500) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", finish);
      process.stdin.removeListener("error", finish);
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const onData = (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on("data", onData);
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
    process.stdin.resume();
  });
}

export function parseHookPayload(rawInput) {
  if (typeof rawInput !== "string") return {};
  const trimmed = rawInput.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function isSameFilePath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(String(a));
  const nb = path.resolve(String(b));
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function cleanId(v) {
  if (typeof v !== "string") return "";
  const s = v.trim();
  return s && s.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(s) ? s : "";
}

export function resolveSessionId(payload = {}, env = process.env) {
  return (
    cleanId(payload.root_conversation_id) ||
    cleanId(payload.parent_conversation_id) ||
    cleanId(payload.conversation_id) ||
    cleanId(payload.session_id) ||
    cleanId(payload.cascade_id) ||
    cleanId(env.ANTIGRAVITY_ROOT_CONVERSATION_ID) ||
    cleanId(env.ANTIGRAVITY_PARENT_CONVERSATION_ID) ||
    cleanId(env.ANTIGRAVITY_CONVERSATION_ID) ||
    cleanId(env.CONVERSATION_ID) ||
    ""
  );
}

export function resolveDirectConversationId(payload = {}, env = process.env) {
  return (
    cleanId(payload.conversation_id) ||
    cleanId(payload.session_id) ||
    cleanId(payload.cascade_id) ||
    cleanId(env.ANTIGRAVITY_CONVERSATION_ID) ||
    cleanId(env.CONVERSATION_ID) ||
    ""
  );
}
