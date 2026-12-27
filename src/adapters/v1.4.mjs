import { ack, prepare } from "../core.mjs";

const binding = ({ repo_root, worktree, branch, session_id }) =>
  ({ repo_root, worktree, branch, session_id });
const session = (id, generation, rawBinding, dirtyCount = 0) => ({
  session_id: id, lifecycle: "active", activity: "idle", generation,
  binding: binding(rawBinding),
  git: { head_sha: null, is_clean: dirtyCount === 0, dirty_count: dirtyCount },
});

function stateFor(owner, live, { pending = null, successor = null } = {}) {
  const sessions = { [owner.active_session_id]: session(owner.active_session_id, owner.generation, owner.binding, live.dirtyFiles.length) };
  if (successor) sessions[successor.session_id] = session(successor.session_id, successor.generation, successor.binding, live.dirtyFiles.length);
  return { active_session_id: owner.active_session_id, sessions, pending };
}

function checked(result) {
  if (!result.response.ok) {
    const error = new Error(result.response.message);
    error.code = result.response.code;
    throw error;
  }
  return result;
}

export function prepareV1Handoff({ owner, live, toSessionId, batonId, expectedGeneration,
  artifactSha256, preparedAt, requireCleanWorktree = true, replacePending = false, pending = null }) {
  return checked(prepare(stateFor(owner, live, { pending }), {
    from_session_id: owner.active_session_id, to_session_id: toSessionId, baton_id: batonId,
    expected_generation: expectedGeneration, artifact_sha256: artifactSha256,
    binding: binding(live.binding), require_clean_worktree: requireCleanWorktree, replace_pending: replacePending,
  }, preparedAt));
}

export function ackV1Handoff({ owner, live, pending, artifactSha256, committedAt,
  requireCleanWorktree = true }) {
  return checked(ack(stateFor(owner, live, {
    pending: { from_session_id: pending.from_session_id, to_session_id: pending.to_session_id,
      baton_id: pending.baton_id, generation: pending.generation, artifact_sha256: artifactSha256,
      prepared_at: pending.prepared_at },
    successor: { session_id: pending.to_session_id, generation: pending.generation, binding: live.binding },
  }), {
    to_session_id: pending.to_session_id, baton_id: pending.baton_id, generation: pending.generation,
    artifact_sha256: artifactSha256, binding: binding(live.binding), require_clean_worktree: requireCleanWorktree,
  }, committedAt, { timeoutMs: pending.timeout_ms ?? 900000 }));
}
