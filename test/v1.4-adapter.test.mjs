import test from "node:test";
import assert from "node:assert/strict";
import { prepareV1Handoff, ackV1Handoff } from "../src/adapters/v1.4.mjs";

const hash = "a".repeat(64);
const time = "2026-12-26T10:00:00.000Z";
const owner = { active_session_id: "old", generation: 1,
  binding: { repo_root: "/repo", worktree: "/repo", branch: "main", session_id: "old", baton_id: "old-baton" } };
const live = { dirtyFiles: [], binding: owner.binding };
const args = { owner, live, toSessionId: "new", batonId: "baton", expectedGeneration: 1,
  artifactSha256: hash, preparedAt: time };

test("v1.4 owner and binding round-trip through v2 prepare and ack", () => {
  const prepared = prepareV1Handoff(args);
  assert.equal(prepared.state.active_session_id, "old");
  assert.equal(prepared.response.phase, "prepared");
  const pending = { ...prepared.state.pending, timeout_ms: 900000 };
  const successor = { ...live, binding: { ...owner.binding, session_id: "new", baton_id: "baton" } };
  const committed = ackV1Handoff({ owner, live: successor, pending, artifactSha256: hash, committedAt: time });
  assert.equal(committed.state.active_session_id, "new");
  assert.equal(committed.state.sessions.old.lifecycle, "superseded");
  assert.deepEqual(owner, args.owner);
  assert.throws(() => ackV1Handoff({ owner, live: successor, pending, artifactSha256: hash,
    committedAt: "2026-12-26T10:15:00.000Z" }), { code: "HANDOFF_TIMEOUT" });
});

test("v1.4 adapter fails closed on invalid transition, dirty repo and mismatched binding", () => {
  assert.throws(() => prepareV1Handoff({ ...args, expectedGeneration: 2 }), { code: "GENERATION_CONFLICT" });
  assert.throws(() => prepareV1Handoff({ ...args, toSessionId: "old" }), { code: "INVALID_ARGUMENT" });
  assert.throws(() => prepareV1Handoff({ ...args, live: { ...live, dirtyFiles: ["README.md"] } }), { code: "WORKTREE_DIRTY" });
  assert.throws(() => prepareV1Handoff({ ...args, live: { ...live, binding: { ...live.binding, branch: "other" } } }), { code: "FINGERPRINT_MISMATCH" });
});
