import path from "node:path";
import { redactSecrets } from "../security.js";
import { truncateUtf8Safe } from "../stable-json.js";
import {
  classifyCheckKind,
  doesBatchPassResolveMissingFailure,
  doesPassResolveFailure,
  extractBatchCheckIdentities,
  extractCheckIdentity,
  extractCompoundPassIdentities,
  formatCheckDisplayName,
  stripCheckDurationSuffix
} from "../check-identity.js";
import {
  MAX_OUTLINE_CACHE_DB_ENTRIES,
  MAX_OUTLINE_JSON_BYTES
} from "./schema.js";

export {
  classifyCheckKind,
  doesBatchPassResolveMissingFailure,
  doesPassResolveFailure,
  extractBatchCheckIdentities,
  extractCheckIdentity,
  extractCompoundPassIdentities,
  formatCheckDisplayName,
  stripCheckDurationSuffix
};

const MAX_FAILURE_EXCERPT_LINES = 5;
const MAX_FAILURE_EXCERPT_BYTES = 500;
const MAX_CHECKPOINT_UNRESOLVED = 5;
const WORKSPACE_CHECKPOINT_FAILURE_TTL_MS = 6 * 60 * 60 * 1000;
const CHECK_KEY_EMBEDDED_DURATION_RE = /\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)(?=\||,|$)/i;

function toCompactCheckpointFailure(entry, fallbackKind = "test") {
  if (!entry || typeof entry !== "object") return null;
  const fullCmd = String(entry.command || "").trim();
  const cmd = truncateUtf8Safe(fullCmd, 512);
  const rawName = stripCheckDurationSuffix(entry.name || "");
  const name = truncateUtf8Safe((rawName || cmd || (fallbackKind === "build" ? "build" : "test")).trim(), 80);
  const missingDetails = Boolean(entry.missingDetails);
  const kind = entry.kind || fallbackKind || "test";
  const batchKeys = Array.isArray(entry.batchKeys)
    ? Array.from(
        new Set(
          entry.batchKeys
            .map((k) => String(k || "").trim().replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)(?=\||,|$)/gi, ""))
            .filter(Boolean)
        )
      )
        .sort()
        .slice(0, 12)
    : [];
  const batchCommands = Array.isArray(entry.batchCommands)
    ? entry.batchCommands
        .map((c) => ({
          name: truncateUtf8Safe(stripCheckDurationSuffix(c?.name || ""), 60),
          command: truncateUtf8Safe(String(c?.command || "").trim(), 200)
        }))
        .filter((c) => c.name || c.command)
        .slice(0, 10)
    : [];
  const batchTotalCount = Math.max(0, Number(entry.batchTotalCount || 0));
  const rawCheckKey = typeof entry.checkKey === "string" ? entry.checkKey.trim() : "";
  const checkKey =
    rawCheckKey && !CHECK_KEY_EMBEDDED_DURATION_RE.test(rawCheckKey)
      ? rawCheckKey
      : extractCheckIdentity(kind, name, fullCmd || cmd, { missingDetails, batchKeys }).checkKey;
  return {
    command: cmd,
    name,
    kind,
    checkKey,
    exitCode: missingDetails ? null : (entry.exitCode ?? 1),
    summary: truncateUtf8Safe(String(entry.summary || "").trim(), 220),
    failureExcerpt:
      typeof entry.failureExcerpt === "string"
        ? truncateUtf8Safe(entry.failureExcerpt, MAX_FAILURE_EXCERPT_BYTES)
        : "",
    missingDetails,
    missingFailureCount: missingDetails ? Math.max(1, Number(entry.missingFailureCount || 1)) : 0,
    ...(batchKeys.length > 0 ? { batchKeys } : {}),
    ...(batchCommands.length > 0 ? { batchCommands } : {}),
    ...(batchTotalCount > 0 ? { batchTotalCount } : {}),
    at: entry.at || null
  };
}

function isWorkspaceTimestampExpired(rawAt, nowMs = Date.now(), fallbackAt = null) {
  const effectiveAt = rawAt || fallbackAt;
  if (!effectiveAt) return false;
  const ts = Date.parse(effectiveAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts > WORKSPACE_CHECKPOINT_FAILURE_TTL_MS;
}

function pruneWorkspaceUnresolvedFailures(items = [], nowMs = Date.now(), fallbackAt = null) {
  if (!Array.isArray(items) || items.length === 0) return [];
  return items.filter((item) => {
    if (!item || typeof item !== "object") return false;
    return !isWorkspaceTimestampExpired(item.at, nowMs, fallbackAt);
  });
}

function expandPassIdentitiesFromList(entries = [], fallbackIds = []) {
  const byKey = new Map();
  for (const id of fallbackIds) {
    if (id && !id.isMissingSummary) byKey.set(id.checkKey, id);
  }
  for (const entry of entries) {
    if (!entry) continue;
    const name = stripCheckDurationSuffix(entry.name || "");
    const cmd = String(entry.command || entry.cmd || "").trim();
    if (!name && !cmd) continue;
    const kind = classifyCheckKind(name, cmd);
    for (const pid of extractCompoundPassIdentities(kind, name, cmd)) {
      if (pid && !pid.isMissingSummary && !byKey.has(pid.checkKey)) {
        byKey.set(pid.checkKey, pid);
      }
    }
  }
  return Array.from(byKey.values());
}

function extractPriorUnresolvedFailures(prev, fallbackKind = "test", { isWorkspaceAnon = false, nowMs = Date.now() } = {}) {
  if (!prev || typeof prev !== "object") return [];
  let out = [];
  if (Array.isArray(prev.unresolvedFailures) && prev.unresolvedFailures.length > 0) {
    out = prev.unresolvedFailures
      .map((item) => toCompactCheckpointFailure(item, fallbackKind))
      .filter(Boolean)
      .slice(0, MAX_CHECKPOINT_UNRESOLVED);
  } else if (!prev.ok && prev.outcome !== "timeout" && !prev.timedOut) {
    const one = toCompactCheckpointFailure(prev, fallbackKind);
    out = one ? [one] : [];
  } else if (prev.previousFailure && typeof prev.previousFailure === "object") {
    const one = toCompactCheckpointFailure(prev.previousFailure, fallbackKind);
    out = one ? [one] : [];
  }
  return isWorkspaceAnon ? pruneWorkspaceUnresolvedFailures(out, nowMs, prev.at || null) : out;
}

function mergeCheckpointFailures(newItems = [], existingItems = [], limit = MAX_CHECKPOINT_UNRESOLVED) {
  const byKey = new Map();
  const out = [];
  for (const item of [...newItems, ...existingItems]) {
    if (!item) continue;
    const dedupKey = item.checkKey || `${item.kind}:${item.command || item.name}`;
    if (byKey.has(dedupKey)) continue;
    byKey.set(dedupKey, true);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function removeVerifiedFailures(failures, passIds, kind, { batch = false, total = 0 } = {}) {
  return failures.filter((failure) => {
    if (failure.missingDetails) {
      return !batch || !doesBatchPassResolveMissingFailure(passIds, failure, { passTotalCount: total });
    }
    const identity = extractCheckIdentity(failure.kind || kind, failure.name || "", failure.command || "");
    return !passIds.some((pass) =>
      pass.checkKey === failure.checkKey || doesPassResolveFailure(pass, identity)
    );
  });
}

function normalizeFailureExcerpt(rawExcerpt) {
  if (typeof rawExcerpt !== "string" || !rawExcerpt.trim()) return "";
  let raw = rawExcerpt;
  if (typeof raw.toWellFormed === "function") raw = raw.toWellFormed();
  const cleaned = raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]+/g, " ");
  const redacted = redactSecrets(cleaned).text;
  const lines = redacted
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, MAX_FAILURE_EXCERPT_LINES);
  if (lines.length === 0) return "";
  const joined = lines.join("\n");
  if (Buffer.byteLength(joined, "utf8") <= MAX_FAILURE_EXCERPT_BYTES) {
    return joined;
  }
  return truncateUtf8Safe(joined, MAX_FAILURE_EXCERPT_BYTES).trimEnd();
}

export class CheckpointMethods {
  /** Record modified file paths into the session's structured compaction checkpoint ledger */
  recordModifiedFiles(sessionId, filePaths = [], { worktree = "", tool = null } = {}) {
    this.open();
    const sid = sessionId || "default";
    const list = Array.isArray(filePaths) ? filePaths : [filePaths];
    const cleaned = list
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter(Boolean);
    if (cleaned.length === 0) return this.getSessionCheckpoint(sid);

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const normKey = (p) => {
      const posix = p.replace(/\\/g, "/");
      return process.platform === "win32" ? posix.toLowerCase() : posix;
    };

    const MAX_CHECKPOINT_FILES = 30;
    this._withBusyRetry(() => {
      let inTx = false;
      try {
        this.db.exec("BEGIN IMMEDIATE;");
        inTx = true;
        const row = this.db
          .prepare("SELECT worktree, modified_files_json, last_test_json, last_build_json FROM session_checkpoints WHERE session_id = ?")
          .get(sid);

        let existing = [];
        if (row?.modified_files_json) {
          try {
            const parsed = JSON.parse(row.modified_files_json);
            if (Array.isArray(parsed)) existing = parsed;
          } catch {}
        }

        const byKey = new Map();
        for (const item of existing) {
          if (!item) continue;
          const p = typeof item === "string" ? item : item.path;
          if (!p) continue;
          byKey.set(normKey(p), typeof item === "string" ? { path: p, edits: 1, lastTool: null, updatedAt: nowIso } : item);
        }

        for (const rawPath of cleaned) {
          const displayPath = worktree
            ? (() => {
                const rel = path.relative(worktree, rawPath);
                if (rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel)) {
                  return rel.replace(/\\/g, "/");
                }
                return rawPath.replace(/\\/g, "/");
              })()
            : rawPath.replace(/\\/g, "/");
          const k = normKey(displayPath);
          const prev = byKey.get(k);
          byKey.delete(k); // Move to most-recent end
          byKey.set(k, {
            path: displayPath,
            edits: (prev?.edits || 0) + 1,
            lastTool: tool || prev?.lastTool || null,
            updatedAt: nowIso
          });
        }

        const merged = Array.from(byKey.values()).slice(-MAX_CHECKPOINT_FILES);
        this.db
          .prepare(`
            INSERT INTO session_checkpoints (session_id, worktree, modified_files_json, last_test_json, last_build_json, updated_ts, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
              worktree = CASE WHEN excluded.worktree != '' THEN excluded.worktree ELSE session_checkpoints.worktree END,
              modified_files_json = excluded.modified_files_json,
              updated_ts = excluded.updated_ts,
              updated_at = excluded.updated_at
          `)
          .run(
            sid,
            worktree || row?.worktree || "",
            JSON.stringify(merged),
            row?.last_test_json ?? null,
            row?.last_build_json ?? null,
            now,
            nowIso
          );

        this.db.exec("COMMIT;");
        inTx = false;
      } catch (err) {
        if (inTx) {
          try { this.db.exec("ROLLBACK;"); } catch {}
        }
        throw err;
      }
    });

    return this.getSessionCheckpoint(sid);
  }

  /** Record latest test or build verification status into the session checkpoint ledger */
  recordVerificationResult(
    sessionId,
    {
      kind = "test",
      command = "",
      ruleId = "",
      exitCode = 0,
      passed = null,
      outcome = null,
      timedOut = false,
      missingDetails = false,
      missingFailureCount = 0,
      summary = "",
      failureExcerpt = "",
      sourceId = null,
      worktree = "",
      batchCommands = null,
      batchTotalCount = 0,
      failedCommands = null,
      passedCommands = null
    } = {}
  ) {
    this.open();
    const sid = sessionId || "default";
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const isBuild = kind === "build";
    const slotKind = isBuild ? "build" : "test";
    const otherSlotKind = isBuild ? "test" : "build";
    const parsedExitCode =
      exitCode !== null &&
      exitCode !== undefined &&
      typeof exitCode !== "boolean" &&
      String(exitCode).trim() !== "" &&
      Number.isFinite(Number(exitCode))
        ? Number(exitCode)
        : null;
    const isTimeout = outcome === "timeout" || timedOut === true;
    const ok = isTimeout
      ? false
      : passed !== null && passed !== undefined
        ? Boolean(passed)
        : parsedExitCode === 0;
    const effectiveOutcome = isTimeout ? "timeout" : ok ? "pass" : "fail";
    const normalizedExcerpt = effectiveOutcome === "fail" ? normalizeFailureExcerpt(failureExcerpt) : "";
    const fullCommand = String(command || "").trim();
    const cleanCommand = truncateUtf8Safe(fullCommand, 140);
    const cleanSummary = truncateUtf8Safe(String(summary || "").trim(), 220);
    const isRunChecks = String(ruleId || "") === "run_checks";
    const batchMeta = isRunChecks
      ? extractBatchCheckIdentities(batchCommands || [], [
          ...(Array.isArray(passedCommands) ? passedCommands : []),
          ...(Array.isArray(failedCommands) ? failedCommands : [])
        ])
      : { identities: [], batchKeys: [], batchCommands: [] };
    const effectiveBatchTotal = Math.max(
      0,
      Number(batchTotalCount || 0) || (isRunChecks ? batchMeta.identities.length : 0)
    );
    const incomingIdentity = extractCheckIdentity(slotKind, "", fullCommand || cleanCommand, {
      missingDetails: effectiveOutcome === "fail" && Boolean(missingDetails),
      batchKeys: batchMeta.batchKeys
    });
    const passedBatchNames =
      effectiveOutcome === "pass" && isRunChecks
        ? Array.from(
            new Set(
              (Array.isArray(passedCommands) && passedCommands.length > 0
                ? passedCommands
                : Array.isArray(batchCommands)
                  ? batchCommands
                  : []
              )
                .map((c) => stripCheckDurationSuffix(c?.name || "") || String(c?.command || "").replace(/\s+/g, " ").trim())
                .filter(Boolean)
            )
          ).slice(0, 4)
        : [];
    let payloadObj = {
      command: cleanCommand,
      ruleId: String(ruleId || ""),
      checkKey: incomingIdentity.checkKey,
      ok,
      outcome: effectiveOutcome,
      exitCode: parsedExitCode,
      summary: cleanSummary,
      sourceId: sourceId || null,
      at: nowIso
    };
    if (isTimeout) {
      payloadObj.timedOut = true;
    }
    if (passedBatchNames.length > 1) {
      payloadObj.batchNames = passedBatchNames;
    }
    if (effectiveOutcome === "fail" && missingDetails) {
      payloadObj.missingDetails = true;
      payloadObj.missingFailureCount = Math.max(1, Number(missingFailureCount) || 1);
      if (batchMeta.batchKeys.length > 0) payloadObj.batchKeys = batchMeta.batchKeys.slice(0, 12);
      if (batchMeta.batchCommands.length > 0) payloadObj.batchCommands = batchMeta.batchCommands.slice(0, 10);
      if (effectiveBatchTotal > 0) payloadObj.batchTotalCount = effectiveBatchTotal;
    }
    if (normalizedExcerpt) {
      payloadObj.failureExcerpt = normalizedExcerpt;
    }

    const applySlotResolution = (prevObj, priorList, remainingList) => {
      if (!prevObj || typeof prevObj !== "object") return null;
      if (remainingList.length >= priorList.length) return null;
      const copy = { ...prevObj };
      const wasTimeout = copy.outcome === "timeout" || copy.timedOut === true;
      if (remainingList.length > 0) {
        copy.unresolvedFailures = remainingList.slice(0, MAX_CHECKPOINT_UNRESOLVED);
        if (copy.previousFailure && typeof copy.previousFailure === "object") {
          copy.previousFailure = remainingList[0];
        }
        return copy;
      }
      delete copy.unresolvedFailures;
      delete copy.previousFailure;
      if (!copy.ok && !wasTimeout) {
        copy.ok = true;
        copy.outcome = "pass";
        copy.exitCode = 0;
        copy.at = nowIso;
        delete copy.failureExcerpt;
        delete copy.missingDetails;
        delete copy.missingFailureCount;
        delete copy.batchKeys;
        delete copy.batchCommands;
        delete copy.batchTotalCount;
      }
      return copy;
    };

    const routeKindToSlot = (checkKind) => {
      if (checkKind === "build") return "build";
      if (checkKind === "test") return "test";
      return slotKind;
    };

    this._withBusyRetry(() => {
      let inTx = false;
      try {
        this.db.exec("BEGIN IMMEDIATE;");
        inTx = true;
        const isWorkspaceAnon = /^workspace:/i.test(sid);
        let prevPrimaryObj = null;
        let prevOtherObj = null;
        let priorUnresolved = [];
        let otherPriorUnresolved = [];
        try {
          const existingRow = this.db
            .prepare("SELECT last_test_json, last_build_json FROM session_checkpoints WHERE session_id = ?")
            .get(sid);
          const rawPrimary = isBuild ? existingRow?.last_build_json : existingRow?.last_test_json;
          const rawOther = isBuild ? existingRow?.last_test_json : existingRow?.last_build_json;
          if (rawPrimary) {
            try {
              prevPrimaryObj = JSON.parse(rawPrimary);
              priorUnresolved = extractPriorUnresolvedFailures(prevPrimaryObj, slotKind, {
                isWorkspaceAnon,
                nowMs: now
              });
            } catch {}
          }
          if (rawOther) {
            try {
              prevOtherObj = JSON.parse(rawOther);
              otherPriorUnresolved = extractPriorUnresolvedFailures(prevOtherObj, otherSlotKind, {
                isWorkspaceAnon,
                nowMs: now
              });
            } catch {}
          }
        } catch {}

        let writePrimary = true;
        let updatedOtherSlotObj = null;
        let passIds = [];
        const passEvidence = { batch: isRunChecks && ok, total: effectiveBatchTotal };

        if (isTimeout) {
          if (priorUnresolved.length > 0) {
            payloadObj.unresolvedFailures = priorUnresolved.slice(0, MAX_CHECKPOINT_UNRESOLVED);
            payloadObj.previousFailure = priorUnresolved[0];
          }
        } else if (effectiveOutcome === "fail") {
          let remainingPrior = priorUnresolved;
          let remainingOtherPrior = otherPriorUnresolved;
          if (isRunChecks && Array.isArray(passedCommands) && passedCommands.length > 0) {
            passIds = expandPassIdentitiesFromList(
              passedCommands,
              extractBatchCheckIdentities([], passedCommands).identities
            );
            if (passIds.length > 0) {
              remainingPrior = removeVerifiedFailures(remainingPrior, passIds, slotKind);
              remainingOtherPrior = removeVerifiedFailures(remainingOtherPrior, passIds, otherSlotKind);
            }
          }
          const primaryNewFailures = [];
          const otherNewFailures = [];
          if (missingDetails) {
            const missItem = toCompactCheckpointFailure(
              {
                command: cleanCommand,
                name: cleanCommand || cleanSummary || "run_checks",
                kind: slotKind,
                checkKey: incomingIdentity.checkKey,
                exitCode: null,
                summary: cleanSummary,
                failureExcerpt: "",
                missingDetails: true,
                missingFailureCount: Math.max(1, Number(missingFailureCount) || 1),
                batchKeys: batchMeta.batchKeys,
                batchCommands: batchMeta.batchCommands,
                batchTotalCount: effectiveBatchTotal,
                at: nowIso
              },
              slotKind
            );
            if (missItem) primaryNewFailures.push(missItem);
          } else if (isRunChecks && Array.isArray(failedCommands) && failedCommands.length > 0) {
            for (const fc of failedCommands.slice(0, MAX_CHECKPOINT_UNRESOLVED * 2)) {
              const fcName = stripCheckDurationSuffix(fc?.name || "");
              const fcCmd = String(fc?.command || "").trim();
              const fcKind = classifyCheckKind(fcName, fcCmd);
              const fcSlot = routeKindToSlot(fcKind);
              const fcId = extractCheckIdentity(fcKind, fcName, fcCmd);
              const item = toCompactCheckpointFailure(
                {
                  command: fcCmd || fcName || cleanCommand,
                  name: fcName || fcCmd || cleanCommand,
                  kind: fcKind,
                  checkKey: fcId.checkKey,
                  exitCode: parsedExitCode ?? 1,
                  summary: cleanSummary,
                  failureExcerpt: normalizedExcerpt,
                  missingDetails: false,
                  at: nowIso
                },
                fcSlot
              );
              if (!item) continue;
              if (fcSlot === otherSlotKind) {
                otherNewFailures.push(item);
              } else {
                primaryNewFailures.push(item);
              }
            }
          } else {
            const item = toCompactCheckpointFailure(
              {
                command: fullCommand || cleanCommand,
                name: cleanCommand || slotKind,
                kind: slotKind,
                checkKey: incomingIdentity.checkKey,
                exitCode: parsedExitCode ?? 1,
                summary: cleanSummary,
                failureExcerpt: normalizedExcerpt,
                missingDetails: false,
                at: nowIso
              },
              slotKind
            );
            if (item) primaryNewFailures.push(item);
          }

          if (otherNewFailures.length > 0) {
            const otherMergedFailures = mergeCheckpointFailures(otherNewFailures, remainingOtherPrior);
            const firstOther = otherNewFailures[0];
            updatedOtherSlotObj = {
              command: truncateUtf8Safe(firstOther.command || cleanCommand, 140),
              ruleId: String(ruleId || ""),
              checkKey: firstOther.checkKey,
              ok: false,
              outcome: "fail",
              exitCode: parsedExitCode ?? 1,
              summary: cleanSummary,
              sourceId: sourceId || null,
              at: nowIso,
              ...(normalizedExcerpt ? { failureExcerpt: normalizedExcerpt } : {}),
              ...(otherMergedFailures.length > 0 ? { unresolvedFailures: otherMergedFailures } : {})
            };
          } else if (remainingOtherPrior.length < otherPriorUnresolved.length) {
            updatedOtherSlotObj = applySlotResolution(prevOtherObj, otherPriorUnresolved, remainingOtherPrior);
          }

          if (primaryNewFailures.length > 0) {
            const mergedFailures = mergeCheckpointFailures(primaryNewFailures, remainingPrior);
            if (mergedFailures.length > 0) {
              payloadObj.unresolvedFailures = mergedFailures;
            }
          } else if (otherNewFailures.length > 0) {
            const primaryPassedCommands = Array.isArray(passedCommands)
              ? passedCommands.filter((pc) => {
                  const pcName = stripCheckDurationSuffix(pc?.name || "");
                  const pcCmd = String(pc?.command || pc?.cmd || "").trim();
                  if (!pcName && !pcCmd) return false;
                  return routeKindToSlot(classifyCheckKind(pcName, pcCmd)) === slotKind;
                })
              : [];
            if (primaryPassedCommands.length > 0) {
              const firstPass = primaryPassedCommands[0];
              const passName = stripCheckDurationSuffix(firstPass?.name || "");
              const passCmd = String(firstPass?.command || firstPass?.cmd || "").trim();
              const passId = extractCheckIdentity(slotKind, passName, passCmd || cleanCommand);
              payloadObj.command = truncateUtf8Safe(passCmd || passName || cleanCommand, 140);
              payloadObj.checkKey = passId.checkKey;
              payloadObj.ok = true;
              payloadObj.outcome = "pass";
              payloadObj.exitCode = 0;
              delete payloadObj.failureExcerpt;
              if (remainingPrior.length > 0) {
                payloadObj.unresolvedFailures = remainingPrior.slice(0, MAX_CHECKPOINT_UNRESOLVED);
              }
            } else if (remainingPrior.length < priorUnresolved.length) {
              const resolvedPrimary = applySlotResolution(prevPrimaryObj, priorUnresolved, remainingPrior);
              if (resolvedPrimary) {
                payloadObj = resolvedPrimary;
              } else {
                writePrimary = false;
              }
            } else {
              writePrimary = false;
            }
          } else {
            const mergedFailures = mergeCheckpointFailures([], remainingPrior);
            if (mergedFailures.length > 0) {
              payloadObj.unresolvedFailures = mergedFailures;
            }
          }
        } else {
          // effectiveOutcome === "pass"
          const hasExplicitPassed = Array.isArray(passedCommands) && passedCommands.length > 0;
          passIds = isRunChecks
            ? expandPassIdentitiesFromList(
                hasExplicitPassed
                  ? passedCommands
                  : Array.isArray(batchCommands)
                    ? batchCommands
                    : [],
                hasExplicitPassed
                  ? []
                  : batchMeta.identities.length > 0
                    ? batchMeta.identities
                    : extractCompoundPassIdentities(slotKind, "", fullCommand || cleanCommand)
              )
            : extractCompoundPassIdentities(slotKind, "", fullCommand || cleanCommand);
          const remaining = removeVerifiedFailures(priorUnresolved, passIds, slotKind, passEvidence);
          if (remaining.length > 0) {
            payloadObj.unresolvedFailures = remaining.slice(0, MAX_CHECKPOINT_UNRESOLVED);
          }
          if (otherPriorUnresolved.length > 0 && passIds.length > 0) {
            const remainingOther = removeVerifiedFailures(otherPriorUnresolved, passIds, otherSlotKind, passEvidence);
            updatedOtherSlotObj = applySlotResolution(prevOtherObj, otherPriorUnresolved, remainingOther);
          }
        }

        const primaryPayload = writePrimary ? JSON.stringify(payloadObj) : null;
        const otherPayload = updatedOtherSlotObj ? JSON.stringify(updatedOtherSlotObj) : null;
        const nextTestJson = isBuild ? otherPayload : primaryPayload;
        const nextBuildJson = isBuild ? primaryPayload : otherPayload;
        if (nextTestJson !== null || nextBuildJson !== null) {
          this.db
            .prepare(`
              INSERT INTO session_checkpoints (session_id, worktree, modified_files_json, last_test_json, last_build_json, updated_ts, updated_at)
              VALUES (?, ?, '[]', ?, ?, ?, ?)
              ON CONFLICT(session_id) DO UPDATE SET
                worktree = CASE WHEN excluded.worktree != '' THEN excluded.worktree ELSE session_checkpoints.worktree END,
                last_test_json = CASE WHEN excluded.last_test_json IS NOT NULL THEN excluded.last_test_json ELSE session_checkpoints.last_test_json END,
                last_build_json = CASE WHEN excluded.last_build_json IS NOT NULL THEN excluded.last_build_json ELSE session_checkpoints.last_build_json END,
                updated_ts = excluded.updated_ts,
                updated_at = excluded.updated_at
            `)
            .run(sid, worktree || "", nextTestJson, nextBuildJson, now, nowIso);
        }
        // Resolve matching failures in the other ledger inside this write transaction.
        // Otherwise an unrelated later pass would resurrect a previously cleared child failure.
        if (passIds.length) {
          const root = this.resolveRootSessionId(sid);
          const related = root === sid ? this.getSessionFamilyIds(root).filter((id) => id !== sid) : [root];
          if (related.length) {
            const read = this.db.prepare("SELECT * FROM session_checkpoints WHERE session_id = ?");
            for (const id of related) {
              const row = read.get(id);
              if (!row || (worktree && row.worktree && path.relative(row.worktree, worktree))) continue;
              for (const [field, kind] of [["last_test_json", "test"], ["last_build_json", "build"]]) {
                if (!row[field]) continue;
                let previous;
                try { previous = JSON.parse(row[field]); } catch { continue; }
                const failures = extractPriorUnresolvedFailures(previous, kind);
                if (!failures.length) continue;
                const remaining = removeVerifiedFailures(failures, passIds, kind, passEvidence);
                const resolved = applySlotResolution(previous, failures, remaining);
                if (!resolved) continue;
                if (!remaining.length && resolved.ok && !previous.ok) {
                  resolved.summary = cleanSummary;
                  resolved.sourceId = sourceId || null;
                }
                this.db.prepare(`UPDATE session_checkpoints SET ${field} = ? WHERE session_id = ?`)
                  .run(JSON.stringify(resolved), id);
              }
            }
          }
        }
        this.db.exec("COMMIT;");
        inTx = false;
      } catch (err) {
        if (inTx) {
          try { this.db.exec("ROLLBACK;"); } catch {}
        }
        throw err;
      }
    });

    return this.getSessionCheckpoint(sid);
  }

  /** Retrieve compact structured session checkpoint for compaction recovery */
  getSessionCheckpoint(sessionId, options = {}) {
    this.open();
    const sid = sessionId || "default";
    const rawSinceTs = options && typeof options === "object" ? options.sinceTs : 0;
    const parsedSinceTs =
      rawSinceTs !== null && rawSinceTs !== undefined && rawSinceTs !== "" && typeof rawSinceTs !== "boolean"
        ? Number(rawSinceTs)
        : NaN;
    const effSinceTs = Number.isFinite(parsedSinceTs) && parsedSinceTs > 0 ? parsedSinceTs : 0;
    const isAggregateScope = sid === "all" || sid === "lifetime" || sid === "app";
    const rows = [];
    if (isAggregateScope) {
      const aggRow =
        sid === "app" && effSinceTs > 0
          ? this.db
              .prepare("SELECT * FROM session_checkpoints WHERE updated_ts >= ? ORDER BY updated_ts DESC LIMIT 1")
              .get(effSinceTs)
          : this.db
              .prepare("SELECT * FROM session_checkpoints ORDER BY updated_ts DESC LIMIT 1")
              .get();
      if (aggRow) rows.push(aggRow);
    } else {
      const rootSid = typeof this.resolveRootSessionId === "function" ? this.resolveRootSessionId(sid) : sid;
      const selectStmt = this.db.prepare("SELECT * FROM session_checkpoints WHERE session_id = ?");
      const rootRow = rootSid && rootSid !== sid ? selectStmt.get(rootSid) : null;
      const sidRow = selectStmt.get(sid);
      if (rootRow) rows.push(rootRow);
      if (sidRow) rows.push(sidRow);
    }

    if (rows.length === 0) {
      return {
        worktree: "",
        modifiedFiles: [],
        modifiedFileCount: 0,
        lastTest: null,
        lastBuild: null,
        updatedAt: null
      };
    }

    const decodeSlot = (row, rawJson) => {
      if (!rawJson) return null;
      let slot = null;
      try {
        slot = JSON.parse(rawJson);
      } catch {
        return null;
      }
      if (!slot || typeof slot !== "object") return null;
      const isWorkspaceAnon = /^workspace:/i.test(String(row.session_id || sid || ""));
      if (!isWorkspaceAnon) return slot;
      const nowMs = Date.now();
      const copy = { ...slot };
      const hadUnresolved = Array.isArray(copy.unresolvedFailures) && copy.unresolvedFailures.length > 0;
      if (hadUnresolved) {
        const fresh = pruneWorkspaceUnresolvedFailures(copy.unresolvedFailures, nowMs, copy.at || null);
        if (fresh.length > 0) copy.unresolvedFailures = fresh;
        else delete copy.unresolvedFailures;
      }
      if (copy.previousFailure && typeof copy.previousFailure === "object") {
        if (isWorkspaceTimestampExpired(copy.previousFailure.at, nowMs, copy.at || null)) {
          delete copy.previousFailure;
        }
      }
      const isTimeout = copy.outcome === "timeout" || copy.timedOut === true;
      if (!copy.ok && !isTimeout) {
        if (hadUnresolved && !copy.unresolvedFailures) {
          return null;
        }
        if (isWorkspaceTimestampExpired(copy.at, nowMs, null) && !copy.unresolvedFailures) {
          return null;
        }
      }
      return copy;
    };

    const parseRawFiles = (row) => {
      try {
        const parsed = JSON.parse(row.modified_files_json || "[]");
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    if (rows.length === 1) {
      const row = rows[0];
      const rawFiles = parseRawFiles(row);
      const modifiedFiles = rawFiles
        .map((item) => (typeof item === "string" ? item : item?.path))
        .filter(Boolean)
        .reverse()
        .slice(0, 20);

      return {
        worktree: typeof row.worktree === "string" ? row.worktree : "",
        modifiedFiles,
        modifiedFileCount: rawFiles.length,
        lastTest: decodeSlot(row, row.last_test_json),
        lastBuild: decodeSlot(row, row.last_build_json),
        updatedAt: row.updated_at || null
      };
    }

    const normKey = (p) => {
      const posix = String(p).replace(/\\/g, "/");
      return process.platform === "win32" ? posix.toLowerCase() : posix;
    };
    const fileEntries = [];
    for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
      const row = rows[rIdx];
      const rowTs = Number.isFinite(Number(row.updated_ts)) ? Number(row.updated_ts) : 0;
      const parsedFiles = parseRawFiles(row);
      for (let i = 0; i < parsedFiles.length; i += 1) {
        const item = parsedFiles[i];
        const p = typeof item === "string" ? item : item?.path;
        if (!p) continue;
        const itemTs =
          item && typeof item === "object" && typeof item.updatedAt === "string"
            ? Date.parse(item.updatedAt)
            : NaN;
        fileEntries.push({
          path: p,
          key: normKey(p),
          ts: Number.isFinite(itemTs) ? itemTs : rowTs,
          rowIdx: rIdx,
          orderIdx: i
        });
      }
    }
    fileEntries.sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      if (a.rowIdx !== b.rowIdx) return a.rowIdx - b.rowIdx;
      return a.orderIdx - b.orderIdx;
    });
    const dedupFiles = new Map();
    for (const entry of fileEntries) {
      dedupFiles.delete(entry.key);
      dedupFiles.set(entry.key, entry.path);
    }
    const mergedFileList = Array.from(dedupFiles.values());
    const modifiedFiles = mergedFileList.slice().reverse().slice(0, 20);

    const mergeSlots = (fieldName, kind) => {
      const entries = [];
      for (const row of rows) {
        const slot = decodeSlot(row, row[fieldName]);
        if (!slot) continue;
        const at = Date.parse(slot.at);
        const rowTs = Number(row.updated_ts) || 0;
        entries.push({ slot, at: Number.isFinite(at) ? at : rowTs, rowTs, worktree: row.worktree });
      }
      entries.sort((a, b) => b.at - a.at || b.rowTs - a.rowTs);
      if (entries.length < 2) return entries[0]?.slot ?? null;
      const [newer, older] = entries;
      let previous = extractPriorUnresolvedFailures(older.slot, kind);
      if (!previous.length) return newer.slot;
      // Pre-upgrade checkpoints may have recorded a later pass in a different row.
      // Only clear failures covered by that command; preserve unrelated failures.
      const sameWorkspace = !newer.worktree || !older.worktree || !path.relative(newer.worktree, older.worktree);
      if (newer.slot.ok && newer.at > older.at && sameWorkspace && newer.slot.command) {
        const commandKey = extractCheckIdentity(kind, "", newer.slot.command).checkKey;
        if (newer.slot.checkKey && commandKey !== newer.slot.checkKey) {
          // The stored display command may have been shortened and lost a target.
          previous = previous.filter((failure) => failure.checkKey !== newer.slot.checkKey);
        } else {
          const passed = extractCompoundPassIdentities(kind, "", newer.slot.command);
          previous = removeVerifiedFailures(previous, passed, kind);
        }
      }
      if (!previous.length) return newer.slot;
      return {
        ...newer.slot,
        unresolvedFailures: mergeCheckpointFailures(extractPriorUnresolvedFailures(newer.slot, kind), previous,
          entries.length * MAX_CHECKPOINT_UNRESOLVED)
      };
    };

    let bestWorktree = "";
    let bestWorktreeTs = -Infinity;
    let newestUpdatedAt = null;
    let newestUpdatedTs = -Infinity;
    for (const row of rows) {
      const rawTs = Number(row.updated_ts);
      const parsedAt = typeof row.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
      const effTs = Number.isFinite(rawTs) ? rawTs : Number.isFinite(parsedAt) ? parsedAt : 0;
      if (row.updated_at && (newestUpdatedAt === null || effTs > newestUpdatedTs)) {
        newestUpdatedAt = row.updated_at;
        newestUpdatedTs = effTs;
      }
      const wt = typeof row.worktree === "string" ? row.worktree.trim() : "";
      if (wt && (!bestWorktree || effTs >= bestWorktreeTs)) {
        bestWorktree = row.worktree;
        bestWorktreeTs = effTs;
      }
    }

    return {
      worktree: bestWorktree,
      modifiedFiles,
      modifiedFileCount: mergedFileList.length,
      lastTest: mergeSlots("last_test_json", "test"),
      lastBuild: mergeSlots("last_build_json", "build"),
      updatedAt: newestUpdatedAt
    };
  }

  /** Returns true if at least one non-default conversation checkpoint exists (shared MCP server hint) */
  hasNonDefaultCheckpoints() {
    this.open();
    try {
      const row = this.db
        .prepare("SELECT 1 AS hit FROM session_checkpoints WHERE session_id != 'default' LIMIT 1")
        .get();
      return Boolean(row && row.hit === 1);
    } catch {
      return false;
    }
  }

  /** Read git-HEAD-keyed workspace skeleton cache */
  getRepoCache(workspaceDir, headSha, kind, maxAgeMs = 7 * 24 * 3600 * 1000) {
    this.open();
    const normDir = this._normalizeTrackPath(workspaceDir);
    const row = this.db
      .prepare("SELECT payload, updated_ts FROM repo_cache WHERE workspace_dir = ? AND head_sha = ? AND kind = ?")
      .get(normDir, String(headSha || "nogit"), String(kind || "hotspots"));
    if (!row) return null;
    if (maxAgeMs > 0 && Date.now() - Number(row.updated_ts) > maxAgeMs) return null;
    return row.payload;
  }

  /** Write git-HEAD-keyed workspace skeleton cache and prune obsolete commits for same workspace */
  setRepoCache(workspaceDir, headSha, kind, payload) {
    this.open();
    const normDir = this._normalizeTrackPath(workspaceDir);
    const sha = String(headSha || "nogit");
    const k = String(kind || "hotspots");
    const now = Date.now();
    this._withWriteTx(() => {
      this.db
        .prepare("DELETE FROM repo_cache WHERE workspace_dir = ? AND kind = ? AND head_sha != ?")
        .run(normDir, k, sha);
      this.db
        .prepare(`
          INSERT INTO repo_cache (workspace_dir, head_sha, kind, payload, updated_ts)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(workspace_dir, head_sha, kind) DO UPDATE SET
            payload = excluded.payload,
            updated_ts = excluded.updated_ts
        `)
        .run(normDir, sha, k, String(payload ?? ""), now);
    });
  }

  /**
   * Look up persistent L2 outline symbols for a file by normalized path, mtimeMs (±1 ms tolerance), and exact fileSize.
   * Touches updated_ts for LRU recency on hit and returns `{ lineCount, symbols }` or `null`.
   */
  getOutlineCache(filePath, mtimeMs, fileSize, version = null) {
    this.open();
    const norm = this._normalizeTrackPath(filePath);
    if (!norm) return null;
    const mtime = Number(mtimeMs);
    const size = Number(fileSize);
    if (!Number.isFinite(mtime) || !Number.isFinite(size)) return null;

    const row = this.db
      .prepare("SELECT mtime_ms, file_size, line_count, symbols_json FROM outline_cache WHERE file_path = ?")
      .get(norm);
    if (!row) return null;
    if (Math.abs(Number(row.mtime_ms) - mtime) > 1 || Number(row.file_size) !== size) {
      return null;
    }

    let symbols;
    try {
      const entry = JSON.parse(row.symbols_json);
      if (version !== null && entry.version !== version) return null;
      symbols = Array.isArray(entry) ? entry : entry.symbols;
    } catch {
      return null;
    }
    if (!Array.isArray(symbols)) return null;

    try {
      this._withBusyRetry(() => {
        this.db
          .prepare("UPDATE outline_cache SET updated_ts = ? WHERE file_path = ?")
          .run(Date.now(), norm);
      });
    } catch {
      // Best-effort LRU touch
    }

    return {
      lineCount: Number(row.line_count),
      symbols
    };
  }

  /**
   * Persist extracted outline symbols in SQLite L2 cache (bounded to max 512 entries LRU, skipping >128 KB JSON).
   */
  setOutlineCache(filePath, mtimeMs, fileSize, lineCount, symbols, options = {}) {
    this.open();
    const norm = this._normalizeTrackPath(filePath);
    if (!norm || !Array.isArray(symbols)) return false;
    const mtime = Number(mtimeMs);
    const size = Number(fileSize);
    const lines = Math.max(0, Math.trunc(Number(lineCount) || 0));
    if (!Number.isFinite(mtime) || !Number.isFinite(size) || size < 0) return false;

    const symbolsJson = JSON.stringify(options.version ? { version: options.version, symbols } : symbols);
    if (Buffer.byteLength(symbolsJson, "utf8") > MAX_OUTLINE_JSON_BYTES) {
      return false;
    }

    const now = Date.now();
    const cap =
      Number.isFinite(options?.maxEntries) && options.maxEntries > 0
        ? Math.floor(options.maxEntries)
        : MAX_OUTLINE_CACHE_DB_ENTRIES;

    this._withWriteTx(() => {
      this.db
        .prepare(`
          INSERT INTO outline_cache (file_path, mtime_ms, file_size, line_count, symbols_json, updated_ts)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(file_path) DO UPDATE SET
            mtime_ms = excluded.mtime_ms,
            file_size = excluded.file_size,
            line_count = excluded.line_count,
            symbols_json = excluded.symbols_json,
            updated_ts = excluded.updated_ts
        `)
        .run(norm, mtime, Math.trunc(size), lines, symbolsJson, now);

      const countRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM outline_cache").get();
      if (countRow && countRow.cnt > cap) {
        const excess = countRow.cnt - cap;
        this.db
          .prepare(`
            DELETE FROM outline_cache
            WHERE rowid IN (
              SELECT rowid FROM outline_cache
              ORDER BY updated_ts ASC, rowid ASC
              LIMIT ?
            )
          `)
          .run(excess);
      }
    });

    return true;
  }

  /** Delete one path, an array of paths, or all entries from persistent outline_cache */
  deleteOutlineCache(filePath = null) {
    this.open();
    return this._withBusyRetry(() => {
      if (filePath === null || filePath === undefined || filePath === "") {
        const res = this.db.prepare("DELETE FROM outline_cache").run();
        return res.changes || 0;
      }
      if (Array.isArray(filePath)) {
        const norms = Array.from(
          new Set(
            filePath
              .map((p) => (typeof p === "string" ? this._normalizeTrackPath(p) : ""))
              .filter(Boolean)
          )
        );
        if (norms.length === 0) return 0;
        let total = 0;
        for (let i = 0; i < norms.length; i += 400) {
          const batch = norms.slice(i, i + 400);
          const placeholders = batch.map(() => "?").join(",");
          const res = this.db
            .prepare(`DELETE FROM outline_cache WHERE file_path IN (${placeholders})`)
            .run(...batch);
          total += res.changes || 0;
        }
        return total;
      }
      const norm = this._normalizeTrackPath(filePath);
      if (!norm) return 0;
      const res = this.db.prepare("DELETE FROM outline_cache WHERE file_path = ?").run(norm);
      return res.changes || 0;
    });
  }
}
