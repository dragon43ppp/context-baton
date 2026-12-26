import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import os from "node:os";
import {
  checkRotation,
  classifySessionOutput,
  collectGitSnapshot,
  redactSecrets,
  verifyPidIdentity,
} from "./rollover-core.mjs";
import {
  assertSafeCliPrompt,
  checkActiveRelayBeforeSpawn,
  detectSilentRelayStall,
} from "./handoff-guard.mjs";
import {
  addTranscriptEntry,
  redactSecretsAndPii,
} from "./trusted-core.mjs";

export const DEFAULT_THRESHOLD = 200000;
export const AGY_THRESHOLD = 400000;
const DEFAULT_INTERVAL_MS = 30000;

export const MODEL_THRESHOLD_MAP = Object.freeze({
  "gpt-6.3-astra": 200000,
  "astra": 200000,
  "codex": 200000,
  "claude-opus-5-5": 200000,
  "opus-5-5": 200000,
  "claude": 200000,
  "gemini-4-neon": 400000,
  "gemini-4-carbon": 400000,
  "antigravity": 400000,
  "agy": 400000,
});

/**
 * Resolve rollover token threshold by explicit override, model, or driver.
 */
export function resolveRolloverThreshold({ model = null, driver = null, threshold = undefined } = {}) {
  if (threshold !== null && threshold !== undefined && threshold !== "") {
    const num = Number(threshold);
    if (Number.isFinite(num) && num > 0) return num;
  }
  const combined = `${model ?? ""} ${driver ?? ""}`.trim().toLowerCase();
  if (!combined) return DEFAULT_THRESHOLD;
  if (/(?:\bgemini[-_a-z0-9.]*|antigravity|\bagy\b)/.test(combined)) {
    return AGY_THRESHOLD;
  }
  if (/(?:\bgpt[-_a-z0-9.]*|\bastra\b|\bcodex\b|\bclaude[-_a-z0-9.]*|opus[ -]?5\.5)/.test(combined)) {
    return DEFAULT_THRESHOLD;
  }
  return DEFAULT_THRESHOLD;
}

function writeFileAtomic(outPath, content) {
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(outPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return outPath;
}

function buildHandoffMarkdown({ sessionId, title, cwd, tokens, threshold, gitSnapshot, nextSteps }) {
  const steps =
    Array.isArray(nextSteps) && nextSteps.length > 0
      ? nextSteps.map((s) => `- ${s}`).join("\n")
      : "- Resume work cleanly from the verified git snapshot above.";

  const raw = [
    `# Handoff: ${title || sessionId || "Active Session"}`,
    "",
    "## 1. Goal",
    `Continue session \`${sessionId || "unknown"}\` in a fresh context window.`,
    "",
    "## 2. Verified Progress",
    `- Automatic watch gate triggered at **${tokens} / ${threshold}** tokens.`,
    "- Previous session confirmed `IDLE`/`COMPLETED` before rollover.",
    "",
    "## 3. Hard Constraints",
    "- Zero runtime dependencies; never touch `auth.json` or provider credentials.",
    "- Close/archive old window only after successor launch succeeds and PID identity matches.",
    "",
    "## 4. Git State (0-token snapshot)",
    gitSnapshot ? gitSnapshot.markdown : "Skipped.",
    "",
    "## 5. Key Files / Entrypoints",
    `- Working directory: \`${cwd || process.cwd()}\``,
    "",
    "## 6. Next Concrete Steps",
    steps,
  ].join("\n");

  return redactSecrets(raw);
}

function buildSummaryEnv(summary) {
  return {
    CONTEXT_BATON_SUMMARY: JSON.stringify(summary),
    CONTEXT_BATON_TITLE: String(summary.title ?? ""),
    CONTEXT_BATON_SUPERSEDED_BY: summary.supersededBy ? String(summary.supersededBy) : "",
    CONTEXT_BATON_BATON_ID: summary.batonId ? String(summary.batonId) : "",
    CONTEXT_BATON_GENERATION: summary.generation !== null && summary.generation !== undefined ? String(summary.generation) : "",
    CONTEXT_BATON_HANDOFF_PATH: summary.handoffPath ? String(summary.handoffPath) : "",
    CONTEXT_BATON_DECISION_COUNT: String(summary.decisionCount ?? 0),
    CONTEXT_BATON_ARCHIVE_ATTEMPTED_AT: summary.archiveAttemptedAt ?? "",
    CONTEXT_BATON_ARCHIVED_AT: summary.archivedAt ? String(summary.archivedAt) : "",
    CONTEXT_BATON_HANDOFF_CONFIRMED:
      summary.handoffConfirmed === null || summary.handoffConfirmed === undefined
        ? ""
        : String(Boolean(summary.handoffConfirmed)),
  };
}

function runCommandSpec(spec, extraArgs = [], cwd = process.cwd(), envExtra = null) {
  if (!spec) return { ok: true, skipped: true };
  if (typeof spec === "function") {
    return spec(...extraArgs);
  }
  if (!Array.isArray(spec) || spec.length === 0 || typeof spec[0] !== "string") {
    throw new TypeError("Command hook must be a function or non-empty [bin, ...args] array.");
  }
  const [bin, ...baseArgs] = spec;
  const stdout = execFileSync(bin, [...baseArgs, ...extraArgs], {
    cwd,
    encoding: "utf8",
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
    ...(envExtra ? { env: { ...process.env, ...envExtra } } : {}),
  });
  return { ok: true, stdout: stdout.trim() };
}

// Receipt fields come only from this invocation. Process success is transport
// information, and a stale ID from a status file is never proof of a launch.
function parseReceipt(value) {
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null ? value : null;
}

function invokeHook(spec, target, summary, cwd) {
  try {
    const result = typeof spec === "function"
      ? spec(target, { ...summary })
      : runCommandSpec(spec, [target, JSON.stringify(summary)], cwd, buildSummaryEnv(summary));
    if (typeof result?.stdout === "string") {
      if (result.ok === false || result.dryRun === true || result.skipped === true) return { receipt: null };
      return { receipt: parseReceipt(result.stdout) };
    }
    return { receipt: parseReceipt(result) };
  } catch (err) {
    // Do not include argv, raw stdout, or host diagnostics in errors.
    const timedOut = err?.code === "ETIMEDOUT" || err?.name === "TimeoutError";
    const rejection = !timedOut && typeof err?.status === "number" && parseReceipt(err.stdout);
    return {
      receipt: rejection?.ok === false ? rejection : null,
      failure: timedOut ? "TIMEOUT" : "FAILED",
      notStarted: Array.isArray(spec) && ["ENOENT", "EACCES"].includes(err?.code),
    };
  }
}

function sessionIdentity(value) {
  if (typeof value !== "string") return "";
  const id = value.trim().replace(/^orca_session_id:/, "").trim();
  if (/^(?:-|orca_session_id:|null$|undefined$)/i.test(id)) return "";
  return /^[^\s\x00-\x1f\x7f]+$/.test(id) ? id : "";
}

function normalizeIdentity(field, value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (field === "worktree") {
    const id = text.replace(/^id:/i, "").replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? id.toLowerCase() : id;
  }
  if (field === "provider" && text.toLowerCase() === "agy") return "antigravity";
  return text.toLowerCase();
}

const IDENTITY_FIELDS = {
  provider: ["provider", "driver", "agent"],
  host: ["host", "hostId"],
  worktree: ["worktreeId", "worktree"],
};

function validateSuccessor(receipt, sessionId, expected, src) {
  if (!receipt || receipt.ok !== true) return "SUCCESSOR_NOT_CONFIRMED";
  if (receipt.dryRun === true) return "SUCCESSOR_DRY_RUN";
  if (receipt.skipped === true) return "SUCCESSOR_SKIPPED";
  const id = sessionIdentity(receipt.supersededBy ?? receipt.successorId);
  if (!id) return "MISSING_CONFIRMED_SUCCESSOR";
  if (id === sessionIdentity(sessionId)) return "SELF_SUPERSESSION_FORBIDDEN";
  if ([receipt.supersededBy, receipt.successorId, src.supersededBy, src.nextSessionId]
    .some((hint) => hint != null && sessionIdentity(hint) !== id)) return "SUCCESSOR_ID_MISMATCH";
  if (receipt.dryRun !== false || receipt.skipped !== false || receipt.error ||
      receipt.timedOut || receipt.timeout || receipt.launchUncertain || receipt.launched === false ||
      (receipt.mode !== undefined && receipt.mode !== "on-rollover")) {
    return "SUCCESSOR_NOT_CONFIRMED";
  }
  if (receipt.sourceSessionId != null && sessionIdentity(receipt.sourceSessionId) !== sessionIdentity(sessionId)) {
    return "SUCCESSOR_SOURCE_MISMATCH";
  }
  for (const [field, aliases] of Object.entries(IDENTITY_FIELDS)) {
    const target = expected[field];
    const actual = aliases.filter((key) => receipt[key] != null)
      .map((key) => normalizeIdentity(field, receipt[key]));
    if ((target != null && (!actual.length || normalizeIdentity(field, target) !== actual[0])) ||
        actual.some((v) => !v || v !== actual[0])) return "SUCCESSOR_" + field.toUpperCase() + "_MISMATCH";
  }
  if ((receipt.handoffConfirmed !== undefined && receipt.handoffConfirmed !== true) ||
      /^(failed|failure|refused|rejected|dropped|unconfirmed|error|fenced|timed_out)$/i.test(receipt.promptOutcome)) {
    return "SUCCESSOR_HANDOFF_UNCONFIRMED";
  }
  if (receipt.successorHealthy !== undefined && receipt.successorHealthy !== true) return "SUCCESSOR_UNHEALTHY";
  if (receipt.hostVerified !== true || receipt.ready !== true ||
      (receipt.state != null && !["ready", "working", "idle", "done", "settled", "completed"].includes(receipt.state)) ||
      (receipt.successorVerification != null && receipt.successorVerification.ok !== true)) {
    return "SUCCESSOR_NOT_READY";
  }
  return null;
}

function validateArchive(receipt) {
  if (!receipt) return "ARCHIVE_UNCONFIRMED";
  if (receipt.dryRun === true) return "ARCHIVE_DRY_RUN";
  if (receipt.skipped === true) return "ARCHIVE_SKIPPED";
  if (receipt.ok !== true || receipt.dryRun !== false || receipt.skipped !== false ||
      receipt.error || receipt.timedOut || receipt.timeout ||
      (receipt.mode !== undefined && receipt.mode !== "archive-old")) return "ARCHIVE_DECLINED";
  for (const field of ["archived", "readbackConfirmed", "readbackVerified"]) {
    if (field in receipt && receipt[field] !== true) return "ARCHIVE_READBACK_UNCONFIRMED";
  }
  if ("readback" in receipt && receipt.readback !== true) {
    const check = receipt.readback;
    if (check?.confirmed !== true || check.ok === false || check.archived === false) {
      return "ARCHIVE_READBACK_UNCONFIRMED";
    }
  }
  return null;
}

// A file is both an exclusive cross-process claim and a durable tombstone.
// Even a partial write blocks retries. Never reclaim uncertain launches by age.
function reserveHandoff(cwd, key) {
  const base = path.join(cwd, ".context-baton");
  const dir = path.join(base, "watch-ledger");
  for (const folder of [base, dir]) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(folder).isSymbolicLink()) throw new Error("Invalid watch ledger directory");
  }
  const file = path.join(dir, key + ".json");
  try {
    fs.writeFileSync(file, '{"state":"reserved"}\n', { flag: "wx", mode: 0o600 });
    return file;
  } catch (err) {
    if (err.code === "EEXIST") return null;
    throw err;
  }
}

function loadSessionSource({ session, statusFile, transcriptFile }) {
  if (session && typeof session === "object") {
    return session;
  }
  let parsed = {};
  if (statusFile) {
    parsed = JSON.parse(fs.readFileSync(statusFile, "utf8"));
  }
  if (transcriptFile) {
    parsed = {
      ...parsed,
      output: fs.readFileSync(transcriptFile, "utf8"),
    };
  }
  return parsed;
}

/**
 * Run a single deterministic watch evaluation tick.
 * Dry-run safe by default (apply must be explicitly true to write files or invoke hooks).
 */
export function runWatchTick({
  session = null,
  statusFile = null,
  transcriptFile = null,
  cwd = process.cwd(),
  handoffDir = path.join(cwd, ".handoff"),
  threshold = undefined,
  model = null,
  driver = null,
  apply = false,
  history = [],
  freeRamBytes = os.freemem(),
  onRollover = null,
  archiveOld = null,
  host = null,
  provider = null,
  worktree = null,
  worktreeId = null,
  transcriptExport = null,
  transcriptTrustBoundary = "external_log",
  scope = null,
  expectedPid = null,
  currentPid = null,
  nextSteps = [],
  activeSessions = [],
  lastAccountSwitchAt = null,
  accountSwitchGraceMs = undefined,
  lastUserMessage = undefined,
  lastAssistantMessage = undefined,
  completionMarkers = undefined,
  idleMs = undefined,
  stallThresholdMs = undefined,
  handoffPrompt = null,
  wrapperPath = "",
  platform = process.platform,
  now = undefined,
} = {}) {
  // An injected timestamp freezes test time. In production sample each event separately.
  const timestamp = () => new Date(now ?? Date.now()).toISOString();
  const tickTime = now ?? Date.now();
  const src = loadSessionSource({ session, statusFile, transcriptFile });
  const sessionId = String(src.sessionId || src.id || "session-unknown");
  const title = String(src.title || sessionId);
  const tokens = Number(src.tokens ?? src.tokenCount ?? src.inputTokens ?? 0);
  const output = String(src.output ?? src.transcript ?? "");
  const effectiveCwd = String(src.cwd || cwd);
  const resolvedThreshold = resolveRolloverThreshold({
    model: model ?? src.model ?? null,
    driver: driver ?? src.driver ?? src.agent ?? null,
    threshold,
  });

  // 1. Threshold gate
  if (!Number.isFinite(tokens) || tokens < resolvedThreshold) {
    return {
      action: "none",
      reason: "BELOW_THRESHOLD",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      apply,
    };
  }

  // 2. Session FSM gate (must be IDLE or COMPLETED)
  const classification = classifySessionOutput(output);
  if (!classification.safeToRollover) {
    return {
      action: "blocked",
      reason: "SESSION_NOT_IDLE",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      state: classification.state,
      fsmReason: classification.reason,
      apply,
    };
  }

  // 2b. Silent relay stall guard
  const stall = detectSilentRelayStall({
    state: classification.state,
    lastUserMessage: lastUserMessage ?? src.lastUserMessage ?? "",
    lastAssistantMessage: lastAssistantMessage ?? src.lastAssistantMessage ?? "",
    completionMarkers: completionMarkers ?? src.completionMarkers ?? [],
    idleMs: idleMs ?? src.idleMs ?? 0,
    stallThresholdMs: stallThresholdMs ?? src.stallThresholdMs ?? 0,
  });
  if (stall.stalled) {
    return {
      action: "blocked",
      reason: "SILENT_RELAY_STALL",
      stallReason: stall.reason,
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      state: classification.state,
      apply,
    };
  }

  // 3. Rotation guardrails (duplicate handoff, cooldown, low RAM)
  try {
    checkRotation({
      oldSessionId: sessionId,
      history,
      freeBytes: freeRamBytes,
      now: tickTime,
    });
  } catch (err) {
    return {
      action: "blocked",
      reason: "ROTATION_GUARD_BLOCKED",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
      apply,
    };
  }

  // 3b. Duplicate-launch & account-switch grace guard
  const activeGuard = checkActiveRelayBeforeSpawn({
    sourceSessionId: sessionId,
    activeSessions: activeSessions.length > 0 ? activeSessions : (src.activeSessions ?? []),
    lastAccountSwitchAt: lastAccountSwitchAt ?? src.lastAccountSwitchAt ?? null,
    ...(accountSwitchGraceMs !== undefined ? { accountSwitchGraceMs } : {}),
    now: tickTime,
  });
  if (!activeGuard.allowed) {
    return {
      action: "blocked",
      reason:
        activeGuard.reason === "account_switch_grace_window"
          ? "ACCOUNT_SWITCH_GRACE"
          : "DUPLICATE_ACTIVE_RELAY",
      guardReason: activeGuard.reason,
      waitMs: activeGuard.waitMs,
      existingSessionIds: activeGuard.existingSessionIds,
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      apply,
    };
  }

  // 3c. Windows multiline CLI prompt truncation guard
  const promptToCheck = handoffPrompt ?? src.handoffPrompt ?? null;
  if (promptToCheck !== null) {
    try {
      assertSafeCliPrompt(String(promptToCheck), { platform, wrapperPath });
    } catch (err) {
      return {
        action: "blocked",
        reason: "UNSAFE_CLI_PROMPT",
        sessionId,
        tokens,
        threshold: resolvedThreshold,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
        apply,
      };
    }
  }
  if (Array.isArray(onRollover) && onRollover.length > 1) {
    const effectiveWrapper = wrapperPath || onRollover[0];
    for (const arg of onRollover.slice(1)) {
      if (typeof arg === "string" && /[\r\n]/.test(arg)) {
        try {
          assertSafeCliPrompt(arg, { platform, wrapperPath: effectiveWrapper });
        } catch (err) {
          return {
            action: "blocked",
            reason: "UNSAFE_CLI_PROMPT",
            sessionId,
            tokens,
            threshold: resolvedThreshold,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
            apply,
          };
        }
      }
    }
  }

  // 4. Dry-run safety gate
  if (!apply) {
    return {
      action: "would_rollover",
      reason: "DRY_RUN",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      state: classification.state,
      apply: false,
      handoffPath: null,
      archived: false,
      archivedAt: null,
      archiveAttemptedAt: null,
      lastError: null,
    };
  }

  const expected = {
    host: host ?? src.host ?? src.hostId ?? null,
    worktree: worktreeId ?? worktree ?? src.worktreeId ?? src.worktree ?? null,
    provider: provider ?? src.provider ?? driver ?? src.driver ?? src.agent ?? null,
  };
  const generation = src.generation == null ? null
    : typeof src.generation === "number" || (typeof src.generation === "string" && /^\d+$/.test(src.generation))
      ? Number(src.generation) : NaN;
  const blocked = (reason) => ({
    action: "blocked", reason, sessionId, tokens, threshold: resolvedThreshold, apply,
    archived: false, archivedAt: null, archiveAttemptedAt: null, lastError: reason,
  });
  if (onRollover && (!sessionIdentity(src.sessionId || src.id) ||
      (generation !== null && (!Number.isSafeInteger(generation) || generation < 0)) ||
      Object.entries(expected).some(([field, v]) => v != null && !normalizeIdentity(field, v)))) {
    return blocked("INVALID_HANDOFF_IDENTITY");
  }

  // Reserve before producing artifacts or exporting a transcript. Two watchers
  // using different output directories still share the same workspace ledger.
  const key = crypto.createHash("sha256").update(JSON.stringify([
    normalizeIdentity("host", expected.host ?? os.hostname()),
    normalizeIdentity("worktree", expected.worktree ?? path.resolve(effectiveCwd)),
    sessionIdentity(sessionId), generation,
  ])).digest("hex");
  let claim;
  if (onRollover) {
    try {
      claim = reserveHandoff(cwd, key);
    } catch {
      return blocked("HANDOFF_LEDGER_UNAVAILABLE");
    }
    if (!claim) return blocked("HANDOFF_ALREADY_RESERVED");
  }

  // 5. Isolate artifacts across generations and sanitized ID collisions.
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "session";
  const handoffPath = path.join(handoffDir, `handoff-${safeId}-${key.slice(0, 16)}.md`);
  try {
    writeFileAtomic(handoffPath, buildHandoffMarkdown({
      sessionId, title, cwd: effectiveCwd, tokens, threshold: resolvedThreshold,
      gitSnapshot: collectGitSnapshot(effectiveCwd), nextSteps,
    }));
  } catch (err) {
    if (claim) fs.unlinkSync(claim); // No hook could have run yet.
    throw err;
  }

  // 6. Build structured summary payload
  const effectiveExpectedPid = expectedPid ?? src.expectedPid ?? null;
  const effectiveCurrentPid = currentPid ?? src.currentPid ?? null;
  const summaryBase = {
    title: redactSecrets(title),
    sourceSessionId: sessionId,
    provider: expected.provider,
    driver: driver ?? src.driver ?? src.agent ?? expected.provider,
    host: expected.host,
    worktreeId: expected.worktree,
    supersededBy: null,
    batonId: src.batonId ?? src.baton_id ?? null,
    generation,
    handoffPath,
    decisionCount: Number.isFinite(Number(src.decisionCount ?? src.decision_count))
      ? Number(src.decisionCount ?? src.decision_count)
      : 0,
    archiveAttemptedAt: null,
    archivedAt: null,
    lastError: null,
  };

  // 6a. Pre-rollover redacted transcript snapshot export (opt-in, safe argv, no shell)
  let transcriptExported = false;
  let transcriptPath = null;
  let transcriptSeq = null;
  let transcriptExportReason = "NOT_REQUESTED";
  if (transcriptExport) {
    try {
      const exportEnv = buildSummaryEnv(summaryBase);
      const expRes = typeof transcriptExport === "function"
        ? runCommandSpec(transcriptExport, [sessionId, { ...summaryBase }], effectiveCwd)
        : runCommandSpec(transcriptExport, [sessionId, JSON.stringify(summaryBase)], effectiveCwd, exportEnv);
      const rawSnapshot =
        typeof expRes === "string"
          ? expRes
          : typeof expRes?.stdout === "string"
            ? expRes.stdout
            : typeof expRes?.text === "string"
              ? expRes.text
              : "";
      const redactedSnapshot = redactSecretsAndPii(rawSnapshot).trim();
      if (!redactedSnapshot) {
        transcriptExportReason = "EMPTY_SNAPSHOT";
      } else {
        const indexed = addTranscriptEntry({
          repoRoot: effectiveCwd,
          sessionId,
          text: redactedSnapshot,
          timestamp: new Date(tickTime),
          scope,
          trustBoundary: transcriptTrustBoundary,
          secretPolicy: "redact",
        });
        transcriptExported = true;
        transcriptPath = indexed.path;
        transcriptSeq = indexed.entry.seq;
        transcriptExportReason = "EXPORTED";
      }
    } catch (err) {
      transcriptExportReason = `TRANSCRIPT_EXPORT_FAILED:${redactSecrets(err instanceof Error ? err.message : String(err))}`;
    }
  }

  // 6b. Only a fresh positive receipt can authorize the archive hook.
  let launchError = null;
  if (onRollover) {
    const { receipt, failure, notStarted } = invokeHook(onRollover, handoffPath, summaryBase, effectiveCwd);
    launchError = failure ? "SUCCESSOR_LAUNCH_" + failure
      : receipt?.ok === false ? "SUCCESSOR_LAUNCH_FAILED"
      : validateSuccessor(receipt, sessionId, expected, src);
    if (!launchError) {
      summaryBase.supersededBy = sessionIdentity(receipt.supersededBy ?? receipt.successorId);
      if (!summaryBase.batonId && typeof receipt.batonId === "string") summaryBase.batonId = receipt.batonId;
      summaryBase.hostVerified = true;
      summaryBase.ready = true;
      summaryBase.handoffConfirmed = receipt.handoffConfirmed;
      summaryBase.successorHealthy = receipt.successorHealthy;
      summaryBase.promptOutcome = receipt.promptOutcome;
    }

    // A timeout, malformed response or ambiguous ID may hide a successful
    // launch. Only release the claim when the hook explicitly did not launch.
    const retryable = notStarted || (
      (receipt?.ok === false || receipt?.dryRun === true || receipt?.skipped === true) &&
      !receipt.supersededBy && !receipt.successorId && !receipt.timedOut && !receipt.timeout &&
      !receipt.launchUncertain && receipt.launched !== true
    );
    try {
      if (retryable) fs.unlinkSync(claim);
      else writeFileAtomic(claim, JSON.stringify({
        state: launchError ? "unverified" : "launched", generation, lastError: launchError,
      }) + "\n");
    } catch {
      launchError = "HANDOFF_LEDGER_UNAVAILABLE";
    }
  }

  // 7. PID validation remains mandatory, even for a host-verified successor.
  let archiveReason = "NOT_REQUESTED";
  if (archiveOld) {
    archiveReason = launchError || (!onRollover ? "SUCCESSOR_NOT_CONFIRMED" : null);
    if (!archiveReason) {
      const pidCheck = verifyPidIdentity(effectiveExpectedPid, effectiveCurrentPid);
      if (!pidCheck.ok) {
        archiveReason = `PID_VERIFY_FAILED:${pidCheck.reason}`;
      } else {
        summaryBase.archiveAttemptedAt = timestamp();
        const { receipt, failure } = invokeHook(archiveOld, sessionId, summaryBase, effectiveCwd);
        archiveReason = failure ? "ARCHIVE_" + failure : validateArchive(receipt);
        if (!archiveReason) {
          summaryBase.archivedAt = timestamp();
          archiveReason = "ARCHIVED";
        }
      }
    }
  }

  const archived = summaryBase.archivedAt !== null;
  summaryBase.lastError = launchError || (archiveOld && !archived ? archiveReason : null);
  const failed = launchError && launchError !== "SUCCESSOR_DRY_RUN";
  return {
    action: failed ? "rollover_failed" : "rolled_over",
    reason: launchError || "OK",
    ...(failed ? { error: launchError } : {}),
    sessionId,
    tokens,
    threshold: resolvedThreshold,
    state: classification.state,
    handoffPath,
    transcriptExported,
    transcriptPath,
    transcriptSeq,
    transcriptExportReason,
    successorOk: Boolean(onRollover && !launchError),
    archived,
    archiveReason,
    archiveAttemptedAt: summaryBase.archiveAttemptedAt,
    archivedAt: summaryBase.archivedAt,
    lastError: summaryBase.lastError,
    summary: summaryBase,
    apply: true,
  };
}

/**
 * Poll a session source repeatedly until aborted or --once finishes.
 */
export async function startWatcher({
  intervalMs = DEFAULT_INTERVAL_MS,
  once = false,
  signal = null,
  onTick = null,
  ...tickOpts
} = {}) {
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 50 ? intervalMs : DEFAULT_INTERVAL_MS;
  const runOne = () => {
    const res = runWatchTick(tickOpts);
    if (typeof onTick === "function") onTick(res);
    return res;
  };

  const first = runOne();
  if (once) return first;

  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (signal?.aborted) {
        clearInterval(timer);
        resolve(first);
        return;
      }
      runOne();
    }, safeInterval);

    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          resolve(first);
        },
        { once: true }
      );
    }
  });
}
