#!/usr/bin/env node
/**
 * Fast-path PostToolUse hook for agy-kvguard:
 *  - Invalidates cached file reads after edits/writes.
 *  - Records verification check pass/fail signals in session checkpoints.
 *  - Updates KV-cache lease phase when DB exists.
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
  resolveSessionId,
  suppressSqliteExperimentalWarning
} from "./compile-cache.mjs";
import { getEffectiveConfig } from "../context/lib/config.js";

suppressSqliteExperimentalWarning();
const __filename = fileURLToPath(import.meta.url);

const EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "apply_edits",
  "fast_apply_edits"
]);

function bareToolName(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const idx = Math.max(s.lastIndexOf(":"), s.lastIndexOf("__"));
  return idx !== -1 ? s.slice(idx + 1).replace(/^_/, "") : s;
}

export function isInPlaceEditTool(toolName) {
  const b = bareToolName(toolName);
  return EDIT_TOOLS.has(b) || b.endsWith("apply_edits");
}

export function extractInvalidationTargets(toolName, args = {}, cwd = process.cwd()) {
  const out = [];
  const add = (p) => {
    if (typeof p === "string" && p.trim()) {
      out.push(path.isAbsolute(p.trim()) ? path.resolve(p.trim()) : path.resolve(cwd, p.trim()));
    }
  };
  add(args.Path || args.TargetFile || args.path || args.file_path);
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) add(e?.path);
  }
  return out;
}

export async function processPostToolPayload(payload = {}) {
  if (!payload || typeof payload !== "object") return { ok: true };
  const toolName = String(payload.tool_name || payload.toolCall?.name || "").trim();
  const bare = bareToolName(toolName);
  const args =
    (payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : null) ||
    (payload.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {});
  const cwd = String(payload.cwd || payload.workspace_root || process.cwd());
  const sessionId = resolveSessionId(payload) || "default";
  const directConvId = resolveDirectConversationId(payload);

  const cfg = getEffectiveConfig();
  const dbPath = cfg.dbPath || path.join(os.homedir(), ".agy-kvguard", "context.db");
  if (!fs.existsSync(dbPath)) return { ok: true, skipped: "no_db" };

  const isEdit = isInPlaceEditTool(toolName);
  const isVerifyTool = bare === "run_command" || bare.endsWith("run_checks");
  if (!isEdit && !isVerifyTool && !directConvId) return { ok: true, skipped: "noop" };

  let store = null;
  try {
    const { ContextModeStore } = await import("../context/lib/store.js");
    store = new ContextModeStore({ dbPath, hookMode: true });

    if (isEdit && typeof store.invalidateFileReads === "function") {
      const targets = extractInvalidationTargets(toolName, args, cwd);
      for (const t of targets) {
        try { store.invalidateFileReads(t, sessionId); } catch {}
      }
    }

    if (isVerifyTool && sessionId !== "default") {
      const cmd = String(args.CommandLine || args.command || "").trim();
      if (cmd) {
        const { isRealVerifyCommand, extractCheckIdentity } = await import("../context/lib/check-identity.js");
        if (isRealVerifyCommand(cmd)) {
          const resp = payload.tool_response || payload.toolResult || {};
          const rawOut = typeof resp === "string" ? resp : JSON.stringify(resp);
          const exitCode = Number(resp?.exitCode ?? resp?.exit_code ?? (/\bexited with code [1-9]|\bFAIL\b/i.test(rawOut) ? 1 : 0));
          const id = extractCheckIdentity(cmd);
          if (id && typeof store.recordCheckResult === "function") {
            store.recordCheckResult({
              sessionId,
              command: id.displayName,
              kind: id.kind,
              passed: exitCode === 0,
              exitCode
            });
          }
        }
      }
    }

    if (directConvId) {
      const { recordHookLeaseTransition, WATCHDOG_PHASES } = await import("../context/lib/watchdog-lease-core.js");
      recordHookLeaseTransition(store, directConvId, { phase: WATCHDOG_PHASES.LLM, toolName: bare });
    }
  } catch {
    // Fail-open
  } finally {
    try { store?.close(); } catch {}
  }
  return { ok: true };
}

const isDirectRun = Boolean(process.argv[1] && isSameFilePath(process.argv[1], __filename));
if (isDirectRun) {
  try { enableVersionedCompileCache(); } catch {}
  try {
    const raw = await readStdin(1500);
    await processPostToolPayload(parseHookPayload(raw));
  } catch {}
  process.stdout.write("{}\n");
}
