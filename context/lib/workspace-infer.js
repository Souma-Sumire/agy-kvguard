/**
 * Lightweight workspace directory validation and store-backed workspace inference.
 * Kept strictly zero-dep (node:fs, node:os, node:path only) so MCP servers do not
 * pull in handoff.js / cache-analyzer.js / watchdog-lease.js at startup.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function toFiniteNumber(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function isUncPath(p) {
  if (!p || typeof p !== "string") return false;
  return /^[\\/]{2}/.test(p.trim());
}

export function isExistingDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes("\0") || isUncPath(trimmed)) return false;
  const resolved = path.resolve(trimmed);
  if (isUncPath(resolved)) return false;
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return false;
    const real = fs.realpathSync(resolved);
    if (isUncPath(real)) return false;
    return true;
  } catch {
    return false;
  }
}

export function resolveCanonicalPath(p) {
  const real =
    typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(p)
      : fs.realpathSync(p);
  if (process.platform === "win32") {
    const driveMatch = real.match(/^\\\\\?\\([a-zA-Z]:\\.*)$/);
    if (driveMatch) return driveMatch[1];
  }
  return real;
}

export function isUnsafeBroadRoot(dirPath) {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  if (root) {
    const isFsRoot =
      process.platform === "win32"
        ? resolved.toLowerCase() === root.toLowerCase()
        : resolved === root;
    if (isFsRoot) return true;
  }
  let realResolved = resolved;
  try {
    realResolved = resolveCanonicalPath(resolved);
    const realRoot = path.parse(realResolved).root;
    if (realRoot) {
      const isRealFsRoot =
        process.platform === "win32"
          ? realResolved.toLowerCase() === realRoot.toLowerCase()
          : realResolved === realRoot;
      if (isRealFsRoot) return true;
    }
  } catch {}
  const home = path.resolve(os.homedir());
  let realHome = home;
  try {
    realHome = resolveCanonicalPath(home);
  } catch {}
  const inside = (cand, anc) => {
    const nc = process.platform === "win32" ? cand.toLowerCase() : cand;
    const na = process.platform === "win32" ? anc.toLowerCase() : anc;
    const rel = path.relative(na, nc);
    return (
      rel === "" ||
      (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel))
    );
  };
  return (
    inside(home, resolved) ||
    inside(realHome, resolved) ||
    inside(home, realResolved) ||
    inside(realHome, realResolved)
  );
}

export function isSafeWorkspaceDir(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes("\0") || isUncPath(trimmed) || !path.isAbsolute(trimmed)) {
    return false;
  }
  if (!isExistingDirectory(trimmed)) return false;
  const resolved = path.resolve(trimmed);
  return !isUnsafeBroadRoot(resolved);
}

/**
 * Infer a valid existing workspace directory from SQLite checkpoints, indexed sources, or recent events.
 * Strictly fail-open: returns "" if no existing directory can be inferred.
 */
export function inferWorkspaceFromStore(store, sessionId = "default", sinceTs = null) {
  if (!store) return "";
  try {
    if (typeof store.open === "function") store.open();
    if (!store.db) return "";
    const sid = sessionId || "default";
    const isAll = sid === "all" || sid === "lifetime";
    const sinceNum = sid === "app" ? toFiniteNumber(sinceTs) : null;
    const isApp = sinceNum !== null;
    const sinceIso = isApp ? new Date(sinceNum).toISOString() : null;

    const queries = [
      () =>
        isAll
          ? store.db
              .prepare("SELECT worktree FROM session_checkpoints WHERE worktree != '' ORDER BY updated_ts DESC LIMIT 3")
              .all()
          : isApp
            ? store.db
                .prepare("SELECT worktree FROM session_checkpoints WHERE worktree != '' AND updated_ts >= ? ORDER BY updated_ts DESC LIMIT 3")
                .all(sinceNum)
            : store.db
                .prepare("SELECT worktree FROM session_checkpoints WHERE session_id = ? AND worktree != '' LIMIT 1")
                .all(sid),
      () =>
        isAll
          ? store.db
              .prepare("SELECT worktree FROM sources WHERE worktree != '' ORDER BY created_ts DESC LIMIT 3")
              .all()
          : isApp
            ? store.db
                .prepare("SELECT worktree FROM sources WHERE worktree != '' AND (created_ts >= ? OR created_at >= ?) ORDER BY created_ts DESC LIMIT 3")
                .all(sinceNum, sinceIso)
            : store.db
                .prepare("SELECT worktree FROM sources WHERE session_id = ? AND worktree != '' ORDER BY created_ts DESC LIMIT 3")
                .all(sid),
      () =>
        isAll
          ? store.db
              .prepare("SELECT worktree FROM events WHERE worktree != '' ORDER BY seq DESC LIMIT 3")
              .all()
          : isApp
            ? store.db
                .prepare("SELECT worktree FROM events WHERE worktree != '' AND created_at >= ? ORDER BY seq DESC LIMIT 3")
                .all(sinceIso)
            : store.db
                .prepare("SELECT worktree FROM events WHERE session_id = ? AND worktree != '' ORDER BY seq DESC LIMIT 3")
                .all(sid)
    ];

    for (const run of queries) {
      try {
        const rows = run();
        for (const row of rows || []) {
          if (row?.worktree && isExistingDirectory(row.worktree)) {
            const resolved = path.resolve(row.worktree);
            if (!isUnsafeBroadRoot(resolved)) {
              return resolved;
            }
          }
        }
      } catch {
        // Ignore missing table/column on partial or mock stores
      }
    }
  } catch {
    // Fail-open
  }
  return "";
}
