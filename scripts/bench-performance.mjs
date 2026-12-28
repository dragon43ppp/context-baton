import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const src = process.env.BATON_BENCH_SRC || path.resolve("src");
const { runWatchTick, createWatchScanner } = await import(pathToFileURL(path.join(src, "watch.mjs")));
const { evaluateRollover } = await import(pathToFileURL(path.join(src, "rollover-core.mjs")));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-bench-"));
const results = { node: process.version };

function bench(fn, count) {
  for (let i = 0; i < 30; i++) fn();
  const wall = [];
  const cpu = [];
  let peak = process.memoryUsage().rss;
  for (let i = 0; i < count; i++) {
    const startCpu = process.cpuUsage();
    const start = performance.now();
    fn();
    wall.push(performance.now() - start);
    const used = process.cpuUsage(startCpu);
    cpu.push((used.user + used.system) / 1000);
    peak = Math.max(peak, process.memoryUsage().rss);
  }
  wall.sort((a, b) => a - b);
  cpu.sort((a, b) => a - b);
  const round = (n) => Number(n.toFixed(3));
  return {
    n: count,
    p50_ms: round(wall[Math.floor(count * 0.5)]),
    p95_ms: round(wall[Math.floor(count * 0.95)]),
    cpu_p50_ms: round(cpu[Math.floor(count * 0.5)]),
    cpu_p95_ms: round(cpu[Math.floor(count * 0.95)]),
    throughput_ops_s: round(count / (wall.reduce((a, b) => a + b, 0) / 1000)),
    peak_rss_mb: round(peak / 1048576),
  };
}

try {
  for (const n of [1000, 10000]) {
    const status = path.join(dir, "status.json");
    const transcript = path.join(dir, "transcript.txt");
    const output = "assistant: working\n".repeat(n) + "›\n";
    fs.writeFileSync(status, JSON.stringify({ id: "bench", tokens: 1000 }));
    fs.writeFileSync(transcript, output);
    const options = { statusFile: status, transcriptFile: transcript, threshold: 200000 };
    results[`tick_${n}`] = bench(() => runWatchTick(options), 100);
    if (createWatchScanner) results[`scanner_${n}`] = bench(createWatchScanner(options), 100);
    results[`fsm_${n}`] = bench(() => evaluateRollover({ output }), 100);
  }
  const session = { id: "bench", tokens: 200001, output: "assistant: Done.\n›\n" };
  results.rollover_dry_run = bench(() => runWatchTick({ session, threshold: 200000, apply: false, freeRamBytes: 4 * 1024 ** 3 }), 200);

  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("config", "user.email", "bench@example.invalid");
  git("config", "user.name", "Bench");
  fs.writeFileSync(path.join(repo, "fixture.txt"), "fixture");
  git("add", "fixture.txt");
  git("commit", "-qm", "fixture");
  let seq = 0;
  results.rollover_apply = bench(() => runWatchTick({
    session: { ...session, id: `bench-${seq++}` }, threshold: 200000,
    apply: true, cwd: repo, handoffDir: path.join(dir, "handoff"), freeRamBytes: 4 * 1024 ** 3,
  }), 12);
  console.log(JSON.stringify(results, null, 2));
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
