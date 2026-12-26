import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runWatchTick } from "../src/watch.mjs";

const idle = "assistant: Checks complete.\n──────────\n› \n──────────\n";
const binding = { host: "mock-host", worktreeId: "tree-A", provider: "codex" };
const source = { ...binding, sessionId: "old", generation: 1, tokens: 250000, output: idle };
const pid = { pid: 4321, name: "node.exe", createdAtMs: 1700000000000 };
const archived = { ok: true, dryRun: false, skipped: false };
const ready = { ...archived, ...binding, supersededBy: "new", hostVerified: true, ready: true };

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cb-gates-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd, session: { ...source }, expectedPid: pid, currentPid: pid, apply: true,
    freeRamBytes: 8 * 1024 ** 3, onRollover: () => ready, archiveOld: () => archived,
  };
}

function assertUnarchived(result, label) {
  assert.equal(result.archived, false, label);
  assert.equal(result.archivedAt, null, label);
  assert.equal(result.summary.archivedAt, null, label);
  assert.ok(result.summary.lastError, label);
  assert.equal(result.lastError, result.summary.lastError, label);
}

test("CB-01 | only a strict positive receipt from this launch can authorize archive", (t) => {
  const opts = fixture(t);
  let archives = 0;
  const invalid = {
    empty: {}, missing: undefined, boolean: true, array: [ready], malformed: "{",
    dryRun: { ...ready, dryRun: true }, skipped: { ...ready, skipped: true },
    failure: { ok: false }, implicitOk: { ...ready, ok: undefined },
    implicitApply: { ...ready, dryRun: undefined }, implicitAction: { ...ready, skipped: undefined },
    missingId: { ...ready, supersededBy: undefined }, blank: { ...ready, supersededBy: "  " },
    objectId: { ...ready, supersededBy: {} }, self: { ...ready, supersededBy: " old " },
    prefixedSelf: { ...ready, supersededBy: "orca_session_id:old" },
    conflictingIds: { ...ready, successorId: "other" },
    wrongSource: { ...ready, sourceSessionId: "other" },
    wrongProvider: { ...ready, provider: "other" }, wrongDriver: { ...ready, driver: "other" },
    missingProvider: { ...ready, provider: undefined }, wrongHost: { ...ready, host: "other" },
    missingHost: { ...ready, host: undefined }, wrongWorktree: { ...ready, worktreeId: "other" },
    missingWorktree: { ...ready, worktreeId: undefined },
    submittedOnly: { ...ready, hostVerified: undefined, promptOutcome: "submitted" },
    unverified: { ...ready, hostVerified: false }, starting: { ...ready, ready: false },
    stringFlag: { ...ready, ready: "true" }, unhealthy: { ...ready, successorHealthy: false },
    lostReply: { ...ready, launchUncertain: true }, refused: { ...ready, promptOutcome: "refused" },
    noHandoff: { ...ready, handoffConfirmed: false }, needsLaunch: { ...ready, launched: false },
    contradictoryState: { ...ready, state: "launching" }, inherited: Object.create(ready),
    contradictoryReadback: { ...ready, successorVerification: { ok: false } },
  };
  let generation = 0;
  for (const [label, receipt] of Object.entries(invalid)) {
    const res = runWatchTick({
      ...opts, session: { ...source, generation: ++generation }, requireConfirmedSuccessor: false,
      onRollover: () => receipt,
      archiveOld: () => { archives++; return archived; },
    });
    assertUnarchived(res, label);
    assert.equal(res.successorOk, false, label);
    assert.equal(res.summary.archiveAttemptedAt, null, label);
  }
  assert.equal(archives, 0);
});

test("CB-01 | stale status cannot supply or override the hook's successor", (t) => {
  const opts = fixture(t);
  let archives = 0;
  for (const [i, id] of [undefined, "new"].entries()) {
    const res = runWatchTick({
      ...opts, session: { ...source, nextSessionId: "stale", generation: i + 1 },
      onRollover: () => ({ ...ready, supersededBy: id }),
      archiveOld: () => { archives++; return archived; },
    });
    assertUnarchived(res);
    assert.equal(res.summary.supersededBy, null);
  }
  assert.equal(archives, 0);
});

test("CB-01 | exit zero with empty, invalid, failed or unrelated stdout cannot archive", (t) => {
  const opts = fixture(t);
  let archives = 0;
  const outputs = ["", "{}", "not JSON", '{"ok":false}', '{"ok":true}', JSON.stringify({ ...ready, host: "foreign" })];
  for (const [i, text] of outputs.entries()) {
    const res = runWatchTick({
      ...opts, session: { ...source, generation: i + 1 },
      onRollover: [process.execPath, "-e", "process.stdout.write(" + JSON.stringify(text) + ")"],
      archiveOld: () => { archives++; return archived; },
    });
    assertUnarchived(res);
    assert.equal(res.successorOk, false);
  }
  assert.equal(archives, 0);
});

test("CB-02 | three ticks launch once, preserve the artifact and isolate the next generation", (t) => {
  const opts = fixture(t);
  let launches = 0, archives = 0, exports = 0;
  opts.onRollover = () => { launches++; return ready; };
  opts.archiveOld = () => { archives++; return archived; };
  opts.transcriptExport = () => { exports++; return ""; };
  const first = runWatchTick(opts);
  assert.equal(first.archived, true);
  const original = fs.readFileSync(first.handoffPath, "utf8");
  for (const generation of [1, "1"]) {
    const res = runWatchTick({ ...opts, session: { ...source, generation, title: "changed" } });
    assert.equal(res.reason, "HANDOFF_ALREADY_RESERVED");
  }
  assert.deepEqual([launches, archives, exports], [1, 1, 1]);
  const second = runWatchTick({ ...opts, session: { ...source, generation: 2 } });
  assert.equal(second.archived, true);
  assert.notEqual(second.handoffPath, first.handoffPath);
  assert.equal(fs.readFileSync(first.handoffPath, "utf8"), original);
  assert.equal(launches, 2);
});

test("CB-02 | host, worktree and source distinguish keys even without generation", (t) => {
  const opts = fixture(t);
  let launches = 0;
  for (const change of [{}, { host: "host-b" }, { worktreeId: "tree-B" }, { sessionId: "old-b" }]) {
    const options = {
      ...opts, session: { ...source, generation: undefined, ...change },
      onRollover: () => { launches++; return { ...ready, ...change }; },
    };
    assert.equal(runWatchTick(options).successorOk, true);
    assert.equal(runWatchTick(options).action, "blocked");
  }
  assert.equal(launches, 4);
});

test("CB-02 | explicit rejection and preview permit retry, uncertain launch stays reserved", (t) => {
  const opts = fixture(t);
  let generation = 0;
  for (const reject of [() => ({ ok: false }), () => ({ ok: true, dryRun: true }),
    [process.execPath, "-e", 'console.log(JSON.stringify({ ok: false })); process.exitCode = 1']]) {
    const cfg = { ...opts, session: { ...source, generation: ++generation } };
    assert.equal(runWatchTick({ ...cfg, onRollover: reject }).archived, false);
    assert.equal(runWatchTick(cfg).archived, true);
  }
  for (const uncertain of [() => ({}), () => ({ ...ready, ok: false }),
    () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); }]) {
    const cfg = { ...opts, session: { ...source, generation: ++generation } };
    assert.equal(runWatchTick({ ...cfg, onRollover: uncertain }).archived, false);
    assert.equal(runWatchTick(cfg).reason, "HANDOFF_ALREADY_RESERVED");
  }
});

test("CB-02 | racing Node processes and a restarted watcher share one atomic claim", async (t) => {
  const { cwd } = fixture(t);
  const script = path.join(cwd, "race.mjs");
  const launches = path.join(cwd, "calls.txt");
  const moduleUrl = new URL("../src/watch.mjs", import.meta.url).href;
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    "import { runWatchTick } from " + JSON.stringify(moduleUrl) + ";",
    "const result = runWatchTick({",
    "  session: " + JSON.stringify(source) + ",",
    "  cwd: process.cwd(), apply: true, freeRamBytes: 8 * 1024 ** 3,",
    "  handoffDir: process.argv[2],",
    "  onRollover() {",
    '    fs.appendFileSync("calls.txt", "launch\\n");',
    "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);",
    "    return " + JSON.stringify(ready) + ";",
    "  }",
    "});",
    "console.log(result.reason);",
  ].join("\n"));
  const run = async (dir) => {
    const res = await promisify(execFile)(process.execPath, [script, path.join(cwd, dir)], { cwd, timeout: 15000 });
    return res.stdout.trim();
  };
  assert.deepEqual((await Promise.all([run("one"), run("two")])).sort(), ["HANDOFF_ALREADY_RESERVED", "OK"]);
  assert.equal(await run("restart"), "HANDOFF_ALREADY_RESERVED");
  assert.equal(fs.readFileSync(launches, "utf8"), "launch\n");
});

test("CB-02 | unusable ledger blocks all launch side effects, dry run creates no ledger", (t) => {
  const opts = fixture(t);
  const state = path.join(opts.cwd, ".context-baton");
  let launches = 0;
  opts.onRollover = () => { launches++; return ready; };
  assert.equal(runWatchTick({ ...opts, apply: false }).reason, "DRY_RUN");
  assert.equal(fs.existsSync(state), false);
  fs.writeFileSync(state, "fixture");
  assert.equal(runWatchTick(opts).reason, "HANDOFF_LEDGER_UNAVAILABLE");
  assert.equal(launches, 0);
});

test("CB-03 | skipped, simulated, failed and unverified archives have no completion timestamp", (t) => {
  const opts = fixture(t);
  let generation = 0;
  for (const receipt of [
    { ...archived, skipped: true }, { ...archived, dryRun: true }, { ...archived, ok: false },
    { ...archived, timedOut: true }, { ...archived, archived: false }, { ok: true }, {}, true,
    { ...archived, readbackConfirmed: false }, { ...archived, readback: { confirmed: false } },
    { ...archived, readback: { ok: false, confirmed: true } }, { ...archived, readback: null },
    { stdout: "{}" }, { stdout: "" }, { stdout: "non-JSON" },
  ]) {
    const options = { ...opts, session: { ...source, generation: ++generation } };
    let snapshot;
    const result = runWatchTick({ ...options, archiveOld: (_id, summary) => {
      snapshot = { ...summary };
      summary.archivedAt = "spoof";
      return receipt;
    } });
    assert.equal(result.successorOk, true);
    assert.equal(snapshot.archivedAt, null);
    assert.ok(snapshot.archiveAttemptedAt);
    assert.equal(result.summary.archiveAttemptedAt, snapshot.archiveAttemptedAt);
    assertUnarchived(result);
    assert.equal(runWatchTick(options).reason, "HANDOFF_ALREADY_RESERVED");
  }
});

test("CB-03 | exceptions, timeouts and exit zero without archive JSON stay unconfirmed", (t) => {
  const opts = fixture(t);
  let generation = 0;
  for (const hook of [
    () => { throw new Error("private host diagnostic"); },
    () => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); },
    [process.execPath, "-e", "process.exitCode = 0"],
    [process.execPath, "-e", "console.log('{}')"],
    [process.execPath, "-e", "console.log(JSON.stringify({ok:true,dryRun:false,skipped:false,readbackConfirmed:false}))"],
  ]) {
    const res = runWatchTick({ ...opts, session: { ...source, generation: ++generation }, archiveOld: hook });
    assertUnarchived(res);
    assert.ok(res.archiveAttemptedAt);
    assert.equal(JSON.stringify(res).includes("private host diagnostic"), false);
  }
});

test("CB-03 | completion is visible only after a confirmed archive response", (t) => {
  const opts = fixture(t);
  let seen;
  const result = runWatchTick({ ...opts, archiveOld: (_id, summary) => {
    seen = summary;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    return { ...archived, readback: { ok: true, confirmed: true } };
  } });
  assert.equal(seen.archivedAt, null);
  assert.equal(seen.archiveAttemptedAt, result.archiveAttemptedAt);
  assert.equal(result.archived, true);
  assert.ok(Date.parse(result.archivedAt) > Date.parse(result.archiveAttemptedAt));
  assert.equal(result.summary.archivedAt, result.archivedAt);
  assert.equal(result.lastError, null);
});
