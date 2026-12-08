const RESERVED_CONV_IDS = new Set(["default", "all", "lifetime", "app"]);
export const SUBAGENT_ROLE_RE =
  /(?:^|[-_\s/])(?:sub[-_]?agent|worker|monitor|swarm|research(?:er)?|verifier|review(?:er)?|explor(?:er|e)|audit(?:or)?|investigat(?:or)?|browser|image[-_]?generator)(?:$|[-_\s/])|^(?:DeepCoder|DeepInvestigator)[A-Za-z0-9_-]*$/i;
export const PRIMARY_HOST_AGENT_NAME_RE =
  /^(?:antigravity|main|default|primary|chat|user|assistant|cascade|coordinator)$/i;

// Battle Mode gives a comparison branch a different root, even when a human owns it.
export function isBattleModePayload(payload, options) {
  return [payload, payload?.common, payload?.metadata, options].some((bag) =>
    [bag?.isBattleMode, bag?.is_battle_mode, bag?.isBattleModeFork, bag?.is_battle_mode_fork]
      .some((flag) => flag === true || flag === 1 || flag === "true")
  );
}

export function battleBranchSessionId(payload, directId, env) {
  if (!directId || directId === "default" || !isBattleModePayload(payload)) return "";
  for (const bag of [payload, payload?.common, payload?.metadata]) {
    const parent = bag?.parentConversationId || bag?.parent_conversation_id ||
      bag?.parentSessionId || bag?.parent_session_id;
    if (parent && parent !== directId) return parent;
  }
  if (env?.ANTIGRAVITY_PARENT_CONVERSATION_ID) return env.ANTIGRAVITY_PARENT_CONVERSATION_ID;
  // A worker may supply a role or nesting depth before the host supplies its parent ID.
  return isSubagentLeasePayload(payload, env) ? "" : directId;
}

// Earlier leases inferred a worker solely from a comparison root. A real parent remains authoritative.
export function hasLegacyBattleRoot(lease, payload, directId) {
  return Boolean(lease?.rootSessionId && lease.rootSessionId !== directId &&
    !lease.parentConversationId && !lease.battleWorkerConfirmed && isBattleModePayload(payload));
}

export function sanitizeConversationId(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return "";
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..")) return "";
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return "";
  if (RESERVED_CONV_IDS.has(trimmed.toLowerCase())) return "";
  return trimmed;
}

export function isSubagentLeasePayload(payload = {}, env = process.env) {
  const envSub = String(env?.ANTIGRAVITY_SUBAGENT || "").trim().toLowerCase();
  if (envSub === "1" || envSub === "true") return true;
  const envSwarmWorker = String(env?.ANTIGRAVITY_SWARM_WORKER || "").trim().toLowerCase();
  if (envSwarmWorker === "1" || envSwarmWorker === "true") return true;
  if (env?.ANTIGRAVITY_PARENT_CONVERSATION_ID) return true;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const common =
    payload.common && typeof payload.common === "object" && !Array.isArray(payload.common) ? payload.common : null;
  const meta =
    payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
      ? payload.metadata
      : null;

  for (const bag of [payload, common, meta]) {
    if (!bag) continue;
    if (
      bag.subagent === true ||
      bag.isSubagent === true ||
      bag.is_subagent === true ||
      bag.swarmWorker === true ||
      bag.isSwarmWorker === true ||
      bag.is_swarm_worker === true
    ) {
      return true;
    }
    if (
      (typeof bag.subagentId === "string" && bag.subagentId.trim()) ||
      (typeof bag.subagent_id === "string" && bag.subagent_id.trim())
    ) {
      return true;
    }
    const workerName = [bag.workerName, bag.worker_name, bag.rosterName, bag.roster_name]
      .find((v) => typeof v === "string" && v.trim());
    if (workerName && !PRIMARY_HOST_AGENT_NAME_RE.test(workerName.trim())) {
      return true;
    }
    const swarmObj = bag.swarm && typeof bag.swarm === "object" && !Array.isArray(bag.swarm) ? bag.swarm : null;
    if (swarmObj) {
      if (swarmObj.isWorker === true || swarmObj.is_worker === true) return true;
      const swRole = typeof swarmObj.role === "string" ? swarmObj.role.trim() : "";
      if (swRole && !PRIMARY_HOST_AGENT_NAME_RE.test(swRole) && SUBAGENT_ROLE_RE.test(swRole)) return true;
      const swName = [swarmObj.workerName, swarmObj.worker_name, swarmObj.name]
        .find((v) => typeof v === "string" && v.trim());
      if (swName && !PRIMARY_HOST_AGENT_NAME_RE.test(swName.trim()) && swRole.toLowerCase() !== "coordinator") {
        return true;
      }
    }
    const spec = bag.subagentSpec ?? bag.subagent_spec ?? null;
    if (spec && typeof spec === "object" && !Array.isArray(spec) && Object.keys(spec).length > 0) {
      return true;
    }
    const depth = Number(bag.nestingDepth ?? bag.nesting_depth);
    if (Number.isFinite(depth) && depth > 0) return true;
  }

  const convId = sanitizeConversationId(
    payload.conversationId ||
      payload.conversation_id ||
      common?.conversationId ||
      common?.conversation_id ||
      payload.sessionId ||
      payload.session_id ||
      ""
  );
  const directParent = sanitizeConversationId(
    payload.parentConversationId ||
      payload.parent_conversation_id ||
      common?.parentConversationId ||
      common?.parent_conversation_id ||
      meta?.parentConversationId ||
      meta?.parent_conversation_id ||
      payload.parentSessionId ||
      payload.parent_session_id ||
      meta?.parentSessionId ||
      meta?.parent_session_id ||
      ""
  );
  if (directParent && directParent !== convId) return true;

  const isBattle = isBattleModePayload(payload);
  const rootId = sanitizeConversationId(
    payload.rootConversationId ||
      payload.root_conversation_id ||
      common?.rootConversationId ||
      common?.root_conversation_id ||
      meta?.rootConversationId ||
      meta?.root_conversation_id ||
      env?.ANTIGRAVITY_ROOT_CONVERSATION_ID ||
      ""
  );
  if (!isBattle && convId && rootId && rootId !== convId) return true;

  const roleCandidates = [
    payload.role,
    payload.agentRole,
    payload.agent_role,
    payload.agentType,
    payload.agent_type,
    payload.agentName,
    payload.agent_name,
    payload.swarmRole,
    payload.swarm_role,
    payload.sessionType,
    payload.session_type,
    payload.sessionKind,
    payload.session_kind,
    common?.agentName,
    common?.agent_name,
    common?.role,
    common?.swarmRole,
    common?.swarm_role,
    meta?.role,
    meta?.agentRole,
    meta?.agent_role,
    meta?.agentType,
    meta?.agent_type,
    meta?.agentName,
    meta?.agent_name,
    meta?.swarmRole,
    meta?.swarm_role
  ];
  for (const candidate of roleCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      const clean = candidate.trim();
      if (!PRIMARY_HOST_AGENT_NAME_RE.test(clean) && (clean.toLowerCase() === "self" || SUBAGENT_ROLE_RE.test(clean))) {
        return true;
      }
    }
  }
  return false;
}
