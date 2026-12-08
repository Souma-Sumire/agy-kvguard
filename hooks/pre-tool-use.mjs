#!/usr/bin/env node
/**
 * Fast-path PreToolUse hook for agy-kvguard:
 *  - Guards un-ranged large file reads with a compact code outline.
 *  - Wraps noisy CLI commands through hooks/cli-filter.mjs when safe.
 *  - Zero SQLite / zero heavy imports on fast-path allow.
 */
import fs from "node:fs";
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
const __dirname = path.dirname(__filename);
const CLI_FILTER_PATH = path.join(__dirname, "cli-filter.mjs");

const DEFAULT_EXEMPT_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp",
  ".pdf", ".mp4", ".mov", ".webm", ".mp3", ".wav", ".ogg",
  ".zip", ".tar", ".gz", ".7z", ".wasm", ".bin", ".exe", ".dll"
]);

function normalizePayload(raw) {
  if (!raw || typeof raw !== "object") return { toolName: "", args: {}, cwd: process.cwd(), bridgeInput: undefined, payload: {} };
  const bridgeInput = raw.tool_input && typeof raw.tool_input === "object" ? raw.tool_input : undefined;
  const toolName = String(raw.tool_name || raw.toolCall?.name || "").trim();
  const args = bridgeInput || (raw.toolCall?.args && typeof raw.toolCall.args === "object" ? raw.toolCall.args : {});
  const cwd = String(raw.cwd || raw.workspace_root || args.Cwd || args.workdir || process.cwd());
  return { toolName, args, cwd, bridgeInput, payload: raw };
}

function formatVerdict(verdict, bridgeInput) {
  if (bridgeInput !== undefined) {
    if (verdict.decision === "deny") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.reason
        }
      };
    }
    if (verdict.overwrite) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: { ...bridgeInput, ...verdict.overwrite }
        }
      };
    }
    return {};
  }
  return verdict;
}

function parseLineNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

async function handleReadTool(args, cwd, cfg) {
  const rawPath = args.Path || args.AbsolutePath || args.path || args.file_path || "";
  if (typeof rawPath !== "string" || !rawPath.trim()) return { decision: "allow" };
  const absPath = path.isAbsolute(rawPath.trim()) ? rawPath.trim() : path.resolve(cwd, rawPath.trim());
  const ext = path.extname(absPath).toLowerCase();
  if (DEFAULT_EXEMPT_EXTS.has(ext)) return { decision: "allow" };

  const startLine = parseLineNum(args.StartLine ?? args.startLine ?? args.start_line);
  const endLine = parseLineNum(args.EndLine ?? args.endLine ?? args.end_line);
  const maxRange = Math.max(50, Number(cfg.maxLineRange || 800));
  if (startLine && endLine && endLine >= startLine && endLine - startLine + 1 <= maxRange) {
    return { decision: "allow" };
  }

  let stat;
  try {
    stat = fs.statSync(absPath);
    if (!stat.isFile()) return { decision: "allow" };
  } catch {
    return { decision: "allow" };
  }

  const cutoff = Math.max(4096, Number(cfg.cutoffBytes || 40 * 1024));
  if (stat.size <= cutoff) return { decision: "allow" };

  // Large un-ranged file: generate compact outline and guide ranged read
  let outlineText = "";
  try {
    if (stat.size <= 2 * 1024 * 1024) {
      const content = fs.readFileSync(absPath, "utf8");
      const lines = content.split(/\r?\n/);
      const { extractSymbolsFromLines, renderOutlineWithinBudget } = await import("../context/lib/code-outline.js");
      const symbols = extractSymbolsFromLines(absPath, lines);
      if (symbols.length > 0) {
        outlineText = `\n\n${renderOutlineWithinBudget(path.basename(absPath), lines.length, symbols, 3200, 1, { bracketLines: true })}`;
      }
    }
  } catch {}

  const sizeKb = (stat.size / 1024).toFixed(1);
  return {
    decision: "deny",
    reason:
      `[agy-kvguard] File ${path.basename(absPath)} is ${sizeKb} KB (> ${(cutoff / 1024).toFixed(0)} KB). ` +
      `Read specific sections with StartLine/EndLine (<= ${maxRange} lines) or search with batch_search to preserve KV-cache.${outlineText}`
  };
}

async function handleRunCommand(args, cwd, cfg) {
  if (cfg.cliFilter === false) return { decision: "allow" };
  const cmdKey = typeof args.CommandLine === "string" ? "CommandLine" : typeof args.command === "string" ? "command" : "";
  if (!cmdKey) return { decision: "allow" };
  const cmd = args[cmdKey].trim();
  if (!cmd || cmd.includes("cli-filter.mjs") || cmd.length > 2048) return { decision: "allow" };

  const { hasUnsafeShellSyntax, matchFilterRule } = await import("./filter-rules.mjs");
  if (hasUnsafeShellSyntax(cmd)) return { decision: "allow" };
  const rule = matchFilterRule(cmd, { cwd });
  if (!rule) return { decision: "allow" };

  // Never wrap simple short `git status`
  if (/^git\s+status(?:\s+--short|\s+-s)?$/i.test(cmd)) return { decision: "allow" };

  const nodeExe = process.execPath.includes(" ") ? `"${process.execPath}"` : process.execPath;
  const scriptArg = CLI_FILTER_PATH.includes(" ") ? `"${CLI_FILTER_PATH}"` : CLI_FILTER_PATH;
  const encoded = Buffer.from(cmd, "utf8").toString("base64");
  return {
    decision: "allow",
    overwrite: { [cmdKey]: `${nodeExe} ${scriptArg} --b64 ${encoded}` }
  };
}

export async function evaluatePreToolPayload(rawPayload) {
  const { toolName, args, cwd, bridgeInput, payload } = normalizePayload(rawPayload);
  if (!toolName) return { verdict: { decision: "allow" }, bridgeInput };

  const cfg = getEffectiveConfig();
  const bare = toolName.includes(":") ? toolName.slice(toolName.lastIndexOf(":") + 1) : toolName;
  let verdict = { decision: "allow" };

  if (bare === "read_file" || bare === "view_file") {
    verdict = await handleReadTool(args, cwd, cfg);
  } else if (bare === "run_command") {
    verdict = await handleRunCommand(args, cwd, cfg);
  }

  // Lightweight lease touch only when DB already exists & conversationId is known
  const directConvId = resolveDirectConversationId(payload);
  if (directConvId && verdict.decision === "allow" && cfg.dbPath && fs.existsSync(cfg.dbPath)) {
    try {
      const [{ ContextModeStore }, { recordHookLeaseTransition, WATCHDOG_PHASES }] = await Promise.all([
        import("../context/lib/store.js"),
        import("../context/lib/watchdog-lease-core.js")
      ]);
      const store = new ContextModeStore({ dbPath: cfg.dbPath, hookMode: true });
      try {
        recordHookLeaseTransition(store, directConvId, { phase: WATCHDOG_PHASES.TOOL, toolName: bare });
      } finally {
        store.close();
      }
    } catch {}
  }

  return { verdict, bridgeInput };
}

const isDirectRun = Boolean(process.argv[1] && isSameFilePath(process.argv[1], __filename));
if (isDirectRun) {
  try { enableVersionedCompileCache(); } catch {}
  try {
    const raw = await readStdin(1500);
    const payload = parseHookPayload(raw);
    const { verdict, bridgeInput } = await evaluatePreToolPayload(payload);
    process.stdout.write(JSON.stringify(formatVerdict(verdict, bridgeInput)) + "\n");
  } catch {
    process.stdout.write("{}\n");
  }
}
