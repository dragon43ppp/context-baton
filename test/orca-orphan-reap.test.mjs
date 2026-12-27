import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_PROTECTED_SESSION_IDS, reapSettledWorkers } from "../scripts/orca-rollover-hook.mjs";
import { startWatcher } from "../src/watch.mjs";

const hook = fileURLToPath(new URL("../scripts/orca-rollover-hook.mjs", import.meta.url));
const settled = (dispatchId, overrides = {}) => ({
  dispatchId,
  orcaSessionId: `session-${dispatchId}`,
  workerState: "succeeded",
  dispatchStatus: "completed",
  terminalState: "reclaimable",
  projection: { stage: { activity: "done" } },
  resource: { ownerDispatchId: dispatchId, ownershipState: "owned", releaseState: "reclaimable", autoReleaseAt: "2020-01-01T00:00:00Z" },
  ...overrides,
});

function fixture(t, workers, { failRelease = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-reap-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const list = path.join(dir, "workers.json");
  const calls = path.join(dir, "calls.jsonl");
  const cli = path.join(dir, "orca.mjs");
  fs.writeFileSync(list, JSON.stringify({ ok: true, result: { workers } }));
  fs.writeFileSync(cli, `import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args[1] === "worker-list") process.stdout.write(fs.readFileSync(${JSON.stringify(list)}, "utf8"));
else if (args[1] === "worker-release") process.stdout.write(JSON.stringify({ ok: ${!failRelease}, result: { status: "released" } }));
else process.exit(1);
`);
  return { cli, list, calls, readCalls: () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map(JSON.parse) : [] };
}

test("reap-settled releases only due, settled, owned workers and reports skips", (t) => {
  const f = fixture(t, [
    settled("done"),
    settled("active", { workerState: "running" }),
    settled("streaming", { projection: { stage: { activity: "streaming" } } }),
    settled("protected", { orcaSessionId: DEFAULT_PROTECTED_SESSION_IDS[0] }),
    settled("parent-protected", { parentSessionId: DEFAULT_PROTECTED_SESSION_IDS[0] }),
    settled("retained", { resource: { ownerDispatchId: "retained", ownershipState: "owned", releaseState: "reclaimable", retainedReason: "user" } }),
    settled("future", { resource: { ownerDispatchId: "future", ownershipState: "owned", releaseState: "release_pending", autoReleaseAt: "2999-01-01T00:00:00Z" } }),
  ]);
  const result = reapSettledWorkers({ orcaExe: f.cli });
  assert.equal(result.ok, true);
  assert.deepEqual(result.released.map((r) => r.dispatchId), ["done"]);
  assert.equal(result.skipped.length, 6);
  assert.deepEqual(f.readCalls().filter((c) => c[1] === "worker-release"), [["orchestration", "worker-release", "--dispatch", "done", "--json"]]);
});

test("dry-run CLI lists candidates and never calls worker-release", (t) => {
  const f = fixture(t, [settled("done")]);
  const output = JSON.parse(execFileSync(process.execPath, [hook, "reap-settled", "--dry-run", "--json", "--orca-exe", f.cli], { encoding: "utf8" }));
  assert.equal(output.released[0].dryRun, true);
  assert.equal(f.readCalls().filter((c) => c[1] === "worker-release").length, 0);
});

test("malformed or failed worker list fails closed", (t) => {
  const f = fixture(t, [settled("done")]);
  for (const response of [{ ok: false, result: { workers: [settled("done")] } }, { ok: true }, { ok: true, result: { workers: {} } }]) {
    fs.writeFileSync(f.list, JSON.stringify(response));
    const output = reapSettledWorkers({ orcaExe: f.cli });
    assert.equal(output.failClosed, true);
    assert.deepEqual(output.released, []);
  }
  fs.writeFileSync(f.list, "invalid json");
  assert.equal(reapSettledWorkers({ orcaExe: f.cli }).failClosed, true);
  assert.equal(f.readCalls().filter((c) => c[1] === "worker-release").length, 0);
});

test("watch sweeps settled workers without a rollover, but not in dry-run", async (t) => {
  const f = fixture(t, [settled("done")]);
  const session = { sessionId: "main", tokens: 100, output: "idle" };
  const previous = process.env.ORCA_EXE;
  process.env.ORCA_EXE = f.cli;
  t.after(() => { if (previous === undefined) delete process.env.ORCA_EXE; else process.env.ORCA_EXE = previous; });
  const dry = await startWatcher({ once: true, session, apply: false });
  assert.equal(dry.workerReap, undefined);
  const live = await startWatcher({ once: true, session, apply: true });
  assert.equal(live.action, "none");
  assert.deepEqual(live.workerReap.released.map((r) => r.dispatchId), ["done"]);
  assert.equal(f.readCalls().filter((c) => c[1] === "worker-release").length, 1);
});

test("watch runs the sweep on its configured cadence", async () => {
  const controller = new AbortController();
  let ticks = 0;
  let sweeps = 0;
  await startWatcher({
    session: { sessionId: "main", tokens: 100 },
    apply: true,
    intervalMs: 50,
    reapEveryTicks: 2,
    reapWorkers: () => { sweeps++; return { ok: true, released: [], skipped: [] }; },
    signal: controller.signal,
    onTick: () => { if (++ticks === 3) controller.abort(); },
  });
  assert.equal(ticks, 3);
  assert.equal(sweeps, 2);
});


test("hook argument --apply cannot enable watch cleanup", (t) => {
  const f = fixture(t, [settled("done")]);
  const status = path.join(path.dirname(f.cli), "session.json");
  fs.writeFileSync(status, JSON.stringify({ sessionId: "main", tokens: 100 }));
  const cli = fileURLToPath(new URL("../bin/context-baton.mjs", import.meta.url));
  execFileSync(process.execPath, [cli, "watch", "--status", status, "--once", "--json", "--on-rollover-arg", "--apply"], {
    env: { ...process.env, ORCA_EXE: f.cli }, encoding: "utf8",
  });
  assert.deepEqual(f.readCalls(), []);
});


test("Orca dry-run environment keeps watch worker sweep read-only", async (t) => {
  const f = fixture(t, [settled("done")]);
  const oldOrca = process.env.ORCA_EXE;
  const oldDry = process.env.CONTEXT_BATON_ORCA_DRY_RUN;
  process.env.ORCA_EXE = f.cli;
  process.env.CONTEXT_BATON_ORCA_DRY_RUN = "1";
  t.after(() => {
    if (oldOrca === undefined) delete process.env.ORCA_EXE; else process.env.ORCA_EXE = oldOrca;
    if (oldDry === undefined) delete process.env.CONTEXT_BATON_ORCA_DRY_RUN; else process.env.CONTEXT_BATON_ORCA_DRY_RUN = oldDry;
  });
  const result = await startWatcher({ once: true, session: { sessionId: "main", tokens: 100 }, apply: true });
  assert.equal(result.workerReap.released[0].dryRun, true);
  assert.equal(f.readCalls().filter((c) => c[1] === "worker-release").length, 0);
});


test("failed release reports failure and nonzero CLI exit", (t) => {
  const f = fixture(t, [settled("done")], { failRelease: true });
  const result = reapSettledWorkers({ orcaExe: f.cli });
  assert.equal(result.ok, false);
  assert.equal(result.skipped[0].reason, "WORKER_RELEASE_FAILED");
  assert.throws(() => execFileSync(process.execPath, [hook, "reap-settled", "--orca-exe", f.cli], { encoding: "utf8" }), (err) => {
    assert.equal(err.status, 1);
    assert.equal(JSON.parse(err.stdout).skipped[0].reason, "WORKER_RELEASE_FAILED");
    return true;
  });
});
