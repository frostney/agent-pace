// `agent-pace resume`: queue and paced drain for T3 threads that ended on usage limits,
// API/network errors, outdated client versions, or OAuth expiry.
//
// Dispatched before the source parser in cli.ts so existing `{claude,codex,plan}`,
// `claude-pace`, and `codex-pace` help, output, and exit statuses remain unchanged.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { creditsOf, laneSupply, type PaceOptions, type WindowAssessment } from "./assess.ts";
import { RateLimited } from "./errors.ts";
import { withLock } from "./file-lock.ts";
import { commandLine, defaultStateDirectory, type Host } from "./host.ts";
import { numberText, parseFloatText, parseIntText, stringRepr } from "./python-format.ts";
import { dumps, float, isRecord, type Json, type JsonObject } from "./python-json.ts";
import { assessReading, readSource } from "./readings.ts";
import {
  backoffSeconds,
  classifyFailure,
  extractSignInUrl,
  formatResumeMessage,
  parseResetTime,
  type ResetKind,
  type ResumeCategory,
  redactUrls,
} from "./resume-parse.ts";
import {
  inspectT3ThreadState,
  lookupThreadBySessionId,
  normalizeProvider,
  resolveT3Cli,
  scanFailedT3Runs,
  sendT3Resume,
  t3HomeDirectory,
} from "./resume-t3.ts";
import { shellWords } from "./shell-words.ts";
import { isoOrNull, isoUtc } from "./time-format.ts";
import type { ReadingWithLanes, Source } from "./usage.ts";

class UsageError extends Error {}

const DEFAULT_MAX_PER_DRAIN = 2;
const DEFAULT_STAGGER_S = 30;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_INTERVAL_S = 60;
const RESET_BUFFER_S = 5;
const UPDATE_COOLDOWN_S = 300;
const HANDLED_RUN_TTL_S = 7 * 86400;
const THREAD_BACKOFF_TTL_S = 3600;

export interface ResumeEntry {
  readonly id: string;
  readonly threadId: string | null;
  readonly provider: string;
  readonly surface: "t3" | "non-t3";
  readonly error: string;
  readonly category: ResumeCategory;
  readonly details: string | null;
  readonly resetAt: number | null;
  readonly resetKind: ResetKind | null;
  readyAt: number;
  readonly failedAt: number;
  readonly enqueuedAt: number;
  attempts: number;
  readonly maxAttempts: number;
  status: "queued" | "awaiting_auth";
  readonly runId: string | null;
  readonly sessionId: string | null;
  readonly cwd: string | null;
  lastError: string | null;
}

interface ThreadBackoffRecord {
  readonly attempts: number;
  readonly updatedAt: number;
}

interface ResumeState {
  lastScanAt: number | null;
  lastSentAt: Record<string, number>;
  lastUpdateAt: number | null;
  handledRuns: Record<string, number>;
  threadBackoff: Record<string, ThreadBackoffRecord>;
}

interface PendingAuthRecord {
  readonly provider: string;
  readonly threadIds: string[];
  readonly signInUrl: string | null;
  readonly detectedAt: number;
  notifiedAt: number | null;
}

interface ProviderPaceState {
  readonly atLimit: boolean;
  readonly poolReadyAt: number | null;
  readonly allowedBatch: number;
  readonly authFailed: boolean;
  readonly authDetail: string | null;
  readonly signInUrl: string | null;
  readonly observedAt: number | null;
}

function emptyState(): ResumeState {
  return {
    lastScanAt: null,
    lastSentAt: {},
    lastUpdateAt: null,
    handledRuns: {},
    threadBackoff: {},
  };
}

function queuePath(stateDir: string): string {
  return join(stateDir, "resume-queue.json");
}

function statePath(stateDir: string): string {
  return join(stateDir, "resume-state.json");
}

function historyPath(stateDir: string): string {
  return join(stateDir, "resume-history.jsonl");
}

function pendingAuthDir(stateDir: string): string {
  return join(stateDir, "pending-auth");
}

function pendingAuthPath(stateDir: string, provider: string): string {
  const safe = provider.replace(/[^A-Za-z0-9_.-]/g, "_") || "unknown";
  return join(pendingAuthDir(stateDir), `${safe}.json`);
}

function writePrivateAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore on filesystems without POSIX chmod
  }
  renameSync(tmp, path);
}

function appendHistory(stateDir: string, record: JsonObject): void {
  mkdirSync(stateDir, { recursive: true });
  const path = historyPath(stateDir);
  const fd = openSync(path, "a", 0o600);
  try {
    writeSync(fd, `${dumps(record)}\n`);
  } finally {
    closeSync(fd);
  }
}

function readQueue(stateDir: string): ResumeEntry[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(queuePath(stateDir), "utf8"));
    if (!Array.isArray(raw)) {
      return [];
    }
    const out: ResumeEntry[] = [];
    for (const item of raw) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.provider !== "string") {
        continue;
      }
      out.push({
        id: item.id,
        threadId: typeof item.threadId === "string" ? item.threadId : null,
        provider: item.provider,
        surface: item.surface === "non-t3" ? "non-t3" : "t3",
        error: typeof item.error === "string" ? item.error : "unknown",
        category: (typeof item.category === "string" ? item.category : "network") as ResumeCategory,
        details: typeof item.details === "string" ? item.details : null,
        resetAt: typeof item.resetAt === "number" ? item.resetAt : null,
        resetKind: (typeof item.resetKind === "string" ? item.resetKind : null) as ResetKind | null,
        readyAt: typeof item.readyAt === "number" ? item.readyAt : 0,
        failedAt: typeof item.failedAt === "number" ? item.failedAt : 0,
        enqueuedAt: typeof item.enqueuedAt === "number" ? item.enqueuedAt : 0,
        attempts: typeof item.attempts === "number" ? item.attempts : 0,
        maxAttempts: typeof item.maxAttempts === "number" ? item.maxAttempts : DEFAULT_MAX_ATTEMPTS,
        status: item.status === "awaiting_auth" ? "awaiting_auth" : "queued",
        runId: typeof item.runId === "string" ? item.runId : null,
        sessionId: typeof item.sessionId === "string" ? item.sessionId : null,
        cwd: typeof item.cwd === "string" ? item.cwd : null,
        lastError: typeof item.lastError === "string" ? item.lastError : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function entryToJson(e: ResumeEntry, redact = false): JsonObject {
  return {
    id: e.id,
    threadId: e.threadId,
    provider: e.provider,
    surface: e.surface,
    error: e.error,
    category: e.category,
    details: redact && e.category === "oauth_expired" ? redactUrls(e.details) : e.details,
    resetAt: float(e.resetAt),
    resetKind: e.resetKind,
    readyAt: float(e.readyAt),
    failedAt: float(e.failedAt),
    enqueuedAt: float(e.enqueuedAt),
    attempts: e.attempts,
    maxAttempts: e.maxAttempts,
    status: e.status,
    runId: e.runId,
    sessionId: e.sessionId,
    cwd: e.cwd,
    lastError: e.lastError,
  };
}

function writeQueue(stateDir: string, entries: readonly ResumeEntry[]): void {
  mkdirSync(stateDir, { recursive: true });
  writePrivateAtomic(queuePath(stateDir), `${dumps(entries.map((e) => entryToJson(e)))}\n`);
}

function readState(stateDir: string): ResumeState {
  try {
    const raw: unknown = JSON.parse(readFileSync(statePath(stateDir), "utf8"));
    if (!isRecord(raw)) {
      return emptyState();
    }
    const lastSentAt: Record<string, number> = {};
    if (isRecord(raw.lastSentAt)) {
      for (const [k, v] of Object.entries(raw.lastSentAt)) {
        if (typeof v === "number") {
          lastSentAt[k] = v;
        }
      }
    }
    const handledRuns: Record<string, number> = {};
    if (isRecord(raw.handledRuns)) {
      for (const [k, v] of Object.entries(raw.handledRuns)) {
        if (typeof v === "number") {
          handledRuns[k] = v;
        }
      }
    }
    const threadBackoff: Record<string, ThreadBackoffRecord> = {};
    if (isRecord(raw.threadBackoff)) {
      for (const [k, v] of Object.entries(raw.threadBackoff)) {
        if (isRecord(v) && typeof v.attempts === "number" && typeof v.updatedAt === "number") {
          threadBackoff[k] = { attempts: v.attempts, updatedAt: v.updatedAt };
        }
      }
    }
    return {
      lastScanAt: typeof raw.lastScanAt === "number" ? raw.lastScanAt : null,
      lastSentAt,
      lastUpdateAt: typeof raw.lastUpdateAt === "number" ? raw.lastUpdateAt : null,
      handledRuns,
      threadBackoff,
    };
  } catch {
    return emptyState();
  }
}

function writeState(stateDir: string, state: ResumeState, now: number): void {
  mkdirSync(stateDir, { recursive: true });
  const handledRuns: Record<string, Json> = {};
  for (const [k, v] of Object.entries(state.handledRuns)) {
    if (now - v <= HANDLED_RUN_TTL_S) {
      handledRuns[k] = float(v);
    }
  }
  const threadBackoff: Record<string, Json> = {};
  for (const [k, v] of Object.entries(state.threadBackoff)) {
    if (now - v.updatedAt <= THREAD_BACKOFF_TTL_S) {
      threadBackoff[k] = { attempts: v.attempts, updatedAt: float(v.updatedAt) };
    }
  }
  const lastSentAt: Record<string, Json> = {};
  for (const [k, v] of Object.entries(state.lastSentAt)) {
    lastSentAt[k] = float(v);
  }
  const payload: JsonObject = {
    lastScanAt: float(state.lastScanAt),
    lastSentAt,
    lastUpdateAt: float(state.lastUpdateAt),
    handledRuns,
    threadBackoff,
  };
  writePrivateAtomic(statePath(stateDir), `${dumps(payload)}\n`);
}

function readPendingAuth(stateDir: string, provider: string): PendingAuthRecord | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(pendingAuthPath(stateDir, provider), "utf8"));
    if (!isRecord(raw) || typeof raw.provider !== "string") {
      return null;
    }
    const threadIds = Array.isArray(raw.threadIds)
      ? raw.threadIds.filter((x): x is string => typeof x === "string")
      : [];
    return {
      provider: raw.provider,
      threadIds,
      signInUrl: typeof raw.signInUrl === "string" ? raw.signInUrl : null,
      detectedAt: typeof raw.detectedAt === "number" ? raw.detectedAt : 0,
      notifiedAt: typeof raw.notifiedAt === "number" ? raw.notifiedAt : null,
    };
  } catch {
    return null;
  }
}

function writePendingAuth(stateDir: string, record: PendingAuthRecord): string {
  mkdirSync(pendingAuthDir(stateDir), { recursive: true, mode: 0o700 });
  const path = pendingAuthPath(stateDir, record.provider);
  const payload: JsonObject = {
    provider: record.provider,
    threadIds: record.threadIds,
    signInUrl: record.signInUrl,
    detectedAt: float(record.detectedAt),
    notifiedAt: float(record.notifiedAt),
  };
  writePrivateAtomic(path, `${dumps(payload)}\n`);
  return path;
}

function clearPendingAuth(stateDir: string, provider: string): boolean {
  const path = pendingAuthPath(stateDir, provider);
  if (!existsSync(path)) {
    return false;
  }
  rmSync(path, { force: true });
  return true;
}

function listPendingAuth(stateDir: string): PendingAuthRecord[] {
  const dir = pendingAuthDir(stateDir);
  if (!existsSync(dir)) {
    return [];
  }
  const out: PendingAuthRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) {
      continue;
    }
    const provider = name.slice(0, -5);
    const rec = readPendingAuth(stateDir, provider);
    if (rec !== null) {
      out.push(rec);
    }
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

function defaultPaceOptions(stateDir: string): PaceOptions {
  return {
    target: 100,
    band: 3,
    plan: "fill",
    reserve: 10,
    redeemMargin: 2,
    laneHours: 1,
    state: stateDir,
  };
}

function assessProviderFromReading(
  reading: ReadingWithLanes,
  assessments: readonly WindowAssessment[],
  now: number,
  maxPerDrain: number,
): ProviderPaceState {
  const observedAt = reading.pool?.observedAt ?? reading.windows[0]?.observedAt ?? null;
  // Check if every active hub account is currently cooling down (e.g. transient 429s).
  if (reading.pool) {
    const activeAccounts = reading.pool.accounts.filter(
      (a) => a.state === "ok" && (a.weight === null || a.weight > 0),
    );
    if (activeAccounts.length > 0 && activeAccounts.every((a) => a.coolingDown)) {
      const untils = activeAccounts
        .map((a) => a.coolingUntil)
        .filter((t): t is number => t !== null && t > now);
      const earliest = untils.length > 0 ? Math.min(...untils) : now + 60;
      return {
        atLimit: true,
        poolReadyAt: earliest,
        allowedBatch: 0,
        authFailed: false,
        authDetail: null,
        signInUrl: null,
        observedAt,
      };
    }
  }

  const credits = creditsOf(assessments);
  const creditsServing = credits?.drawing === true && (credits.left === null || credits.left > 0);
  const fullBlocking = assessments.filter((a) => !a.othersServe && a.used >= 100);
  if (fullBlocking.length > 0 && !creditsServing) {
    let latestReset: number | null = null;
    for (const a of fullBlocking) {
      const resetEpoch = parseResetTime(a.resetsAt, now, "UTC")?.resetAt ?? null;
      if (resetEpoch !== null && (latestReset === null || resetEpoch > latestReset)) {
        latestReset = resetEpoch;
      }
    }
    return {
      atLimit: true,
      poolReadyAt: latestReset,
      allowedBatch: 0,
      authFailed: false,
      authDetail: null,
      signInUrl: null,
      observedAt,
    };
  }

  const [headroom] = laneSupply(assessments);
  const activeLanes = reading.lanes.active;
  let allowedBatch: number;
  if (headroom === null) {
    // Measuring: follow agent-pace's rule of starting at most 1-2 lanes.
    allowedBatch = Math.min(maxPerDrain, 2);
  } else if (headroom > 0) {
    allowedBatch = Math.min(maxPerDrain, Math.max(1, Math.floor(headroom)));
  } else {
    // Pacing never stops all work a provider can take: keep 1 lane if 0 are active.
    allowedBatch = activeLanes === 0 ? 1 : 0;
  }

  return {
    atLimit: false,
    poolReadyAt: null,
    allowedBatch,
    authFailed: false,
    authDetail: null,
    signInUrl: null,
    observedAt,
  };
}

function isAuthErrorMessage(text: string): boolean {
  return /\b(?:token rejected|expired\?|unauthorized|401|not signed in|authentication_failed|oauth)\b/i.test(
    text,
  );
}

async function readProviderPace(
  provider: string,
  stateDir: string,
  host: Host,
  maxPerDrain: number,
  skipPaceCheck: boolean,
): Promise<ProviderPaceState> {
  if (skipPaceCheck || (provider !== "claude" && provider !== "codex")) {
    return {
      atLimit: false,
      poolReadyAt: null,
      allowedBatch: maxPerDrain,
      authFailed: false,
      authDetail: null,
      signInUrl: null,
      observedAt: null,
    };
  }
  const source: Source = provider;
  const now = host.now();
  try {
    const reading = await readSource(source, stateDir, host);
    const assessments = assessReading(source, reading, defaultPaceOptions(stateDir), now);
    return assessProviderFromReading(reading, assessments, now, maxPerDrain);
  } catch (error) {
    if (error instanceof RateLimited) {
      const retry = error.retryAfter && /^\d+$/.test(error.retryAfter) ? Number(error.retryAfter) : 600;
      return {
        atLimit: true,
        poolReadyAt: now + retry,
        allowedBatch: 0,
        authFailed: false,
        authDetail: null,
        signInUrl: null,
        observedAt: null,
      };
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (isAuthErrorMessage(msg)) {
      return {
        atLimit: false,
        poolReadyAt: null,
        allowedBatch: 0,
        authFailed: true,
        authDetail: msg,
        signInUrl: extractSignInUrl(msg),
        observedAt: null,
      };
    }
    // Transient reading failure: do not block resumes that already have their own parsed reset.
    return {
      atLimit: false,
      poolReadyAt: null,
      allowedBatch: maxPerDrain,
      authFailed: false,
      authDetail: null,
      signInUrl: null,
      observedAt: null,
    };
  }
}

function runAuthNotify(
  command: string,
  authFilePath: string,
  host: Host,
): { ok: boolean; detail: string | null } {
  const words = shellWords(command);
  const [name, ...args] = words.length > 0 ? [...words, authFilePath] : [authFilePath];
  const line = name === undefined ? null : commandLine(name, args, host);
  if (line === null) {
    return { ok: false, detail: `auth-notify command not found: ${stringRepr(name ?? "")}` };
  }
  const result = Bun.spawnSync(line.cmd, {
    ...line.options,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  if (result.exitedDueToTimeout) {
    return { ok: false, detail: "auth-notify timed out after 30s" };
  }
  if (result.exitCode !== 0) {
    const err = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
    return { ok: false, detail: err || `auth-notify exited ${numberText(result.exitCode ?? 1)}` };
  }
  return { ok: true, detail: null };
}

function runClaudeUpdate(host: Host): { ok: boolean; detail: string | null } {
  const line = commandLine("claude", ["update"], host);
  if (line === null) {
    return { ok: false, detail: "claude binary not found on PATH" };
  }
  const result = Bun.spawnSync(line.cmd, {
    ...line.options,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  if (result.exitedDueToTimeout) {
    return { ok: false, detail: "claude update timed out after 120s" };
  }
  if (result.exitCode !== 0) {
    const err = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
    return { ok: false, detail: err || `claude update exited ${numberText(result.exitCode ?? 1)}` };
  }
  return { ok: true, detail: null };
}

function enqueueHelp(prog: string): string {
  return [
    `usage: ${prog} enqueue [-h] [--thread ID] [--provider NAME] [--error TYPE]`,
    `       [--details TEXT] [--message TEXT] [--reset-at TIME] [--session ID]`,
    `       [--cwd PATH] [--run-id ID] [--t3-home DIR] [--state DIR] [--no-stdin] [--json]`,
    "",
    "Record a failed agent turn (Claude Code StopFailure hook JSON on stdin, or flags)",
    "in the local resume queue. Non-T3 sessions (such as desktop-app sessions) are logged",
    "as unresumable without failing the hook.",
    "",
  ].join("\n");
}

function drainHelp(prog: string): string {
  return [
    `usage: ${prog} drain [-h] [--state DIR] [--t3-home DIR] [--t3-cli PATH]`,
    `       [--max-per-drain N] [--stagger SECONDS] [--max-attempts N]`,
    `       [--auth-notify CMD] [--no-scan-t3] [--scan-since TIME]`,
    `       [--skip-pace-check] [--dry-run] [--watch] [--interval SECONDS] [--json]`,
    "",
    "Drain the local resume queue after resets and backoffs pass, paced across threads.",
    "Also scans T3 Code's read-only SQLite state for newly failed runs across Claude,",
    "Codex, and Antigravity threads.",
    "",
  ].join("\n");
}

function statusHelp(prog: string): string {
  return [
    `usage: ${prog} status [-h] [--state DIR] [--json]`,
    "",
    "Show queued threads, pending OAuth expiries (without printing sign-in URLs),",
    "and resume state.",
    "",
  ].join("\n");
}

function clearHelp(prog: string): string {
  return [
    `usage: ${prog} clear [-h] [--thread ID] [--all] [--state DIR] [--json]`,
    "",
    "Remove one thread or all entries from the resume queue.",
    "",
  ].join("\n");
}

function rootHelp(prog: string): string {
  return [
    `usage: ${prog} [-h] {enqueue,drain,status,clear}`,
    "",
    "Queue and pace automatic resumes for T3 Code threads that ended on usage limits,",
    "transient API/network errors, outdated client versions, or OAuth expiry.",
    "",
    "subcommands:",
    "  enqueue   Append a failed turn (StopFailure hook stdin or flags) to the queue",
    "  drain     Scan T3 failures and resume ready threads with pacing and backoff",
    "  status    Inspect the current queue and pending auth handoffs",
    "  clear     Remove queued entries",
    "",
  ].join("\n");
}

function takeFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { value: string; next: number } {
  const arg = argv[index] ?? "";
  const eq = arg.indexOf("=");
  if (eq >= 0) {
    return { value: arg.slice(eq + 1), next: index + 1 };
  }
  const value = argv[index + 1];
  if (value === undefined) {
    throw new UsageError(`error: argument ${flag}: expected one argument`);
  }
  return { value, next: index + 2 };
}

function parseNonNegativeInt(raw: string, flag: string): number {
  const n = parseIntText(raw);
  if (n === null || n < 0) {
    throw new UsageError(`error: argument ${flag}: invalid non-negative integer: ${stringRepr(raw)}`);
  }
  return n;
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = parseIntText(raw);
  if (n === null || n <= 0) {
    throw new UsageError(`error: argument ${flag}: invalid positive integer: ${stringRepr(raw)}`);
  }
  return n;
}

function parseNonNegativeFloat(raw: string, flag: string): number {
  const n = parseFloatText(raw);
  if (n === null || !Number.isFinite(n) || n < 0) {
    throw new UsageError(`error: argument ${flag}: invalid non-negative number: ${stringRepr(raw)}`);
  }
  return n;
}

function readHookStdin(host: Host, noStdin: boolean): Record<string, unknown> {
  if (noStdin) {
    return {};
  }
  let raw = "";
  try {
    raw = host.readStdin ? host.readStdin() : "";
  } catch {
    return {};
  }
  if (!raw.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function upsertEntry(
  queue: ResumeEntry[],
  candidate: ResumeEntry,
  state: ResumeState,
): { action: "enqueued" | "updated" | "exhausted"; entry: ResumeEntry | null } {
  const existingIdx = queue.findIndex((e) => e.threadId !== null && e.threadId === candidate.threadId);
  if (existingIdx >= 0) {
    const existing = queue[existingIdx] as ResumeEntry;
    const resetAt = candidate.resetAt ?? existing.resetAt;
    const resetKind = candidate.resetAt !== null ? candidate.resetKind : existing.resetKind;
    const updated: ResumeEntry = {
      ...existing,
      error: candidate.error,
      category: candidate.category,
      details: candidate.details ?? existing.details,
      resetAt,
      resetKind,
      readyAt: Math.max(candidate.readyAt, resetAt !== null ? resetAt + RESET_BUFFER_S : 0),
      failedAt: Math.max(existing.failedAt, candidate.failedAt),
      status: candidate.category === "oauth_expired" ? "awaiting_auth" : "queued",
      runId: candidate.runId ?? existing.runId,
    };
    queue[existingIdx] = updated;
    return { action: "updated", entry: updated };
  }
  // Carry forward consecutive backoff attempts if this thread recently failed after an auto-resume.
  const prior = candidate.threadId ? state.threadBackoff[candidate.threadId] : undefined;
  const usesBackoff =
    candidate.category === "network" ||
    candidate.category === "client_version" ||
    candidate.category === "max_output_tokens" ||
    (candidate.category === "rate_limit" && candidate.resetAt === null);
  if (prior && candidate.failedAt - prior.updatedAt <= THREAD_BACKOFF_TTL_S && usesBackoff) {
    if (prior.attempts >= candidate.maxAttempts) {
      return { action: "exhausted", entry: null };
    }
    const base =
      candidate.category === "rate_limit" ? 60 : candidate.category === "max_output_tokens" ? 15 : 30;
    const delay = backoffSeconds(prior.attempts + 1, base);
    candidate.attempts = prior.attempts;
    candidate.readyAt = Math.max(candidate.readyAt, candidate.failedAt + delay);
  }
  queue.push(candidate);
  return { action: "enqueued", entry: candidate };
}

async function runEnqueue(argv: readonly string[], prog: string, host: Host): Promise<number> {
  let stateDir = defaultStateDirectory(host.env);
  let t3HomeFlag: string | null = null;
  let threadFlag: string | null = null;
  let providerFlag: string | null = null;
  let errorFlag: string | null = null;
  let detailsFlag: string | null = null;
  let messageFlag: string | null = null;
  let resetAtFlag: string | null = null;
  let sessionFlag: string | null = null;
  let cwdFlag: string | null = null;
  let runIdFlag: string | null = null;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let noStdin = false;
  let jsonOut = false;

  for (let i = 0; i < argv.length; ) {
    const arg = argv[i] ?? "";
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name === "-h" || name === "--help") {
      host.stdout(enqueueHelp(prog));
      return 0;
    }
    if (name === "--no-stdin") {
      noStdin = true;
      i++;
      continue;
    }
    if (name === "--json") {
      jsonOut = true;
      i++;
      continue;
    }
    const { value, next } = takeFlagValue(argv, i, name);
    switch (name) {
      case "--state":
        stateDir = value;
        break;
      case "--t3-home":
        t3HomeFlag = value;
        break;
      case "--thread":
        threadFlag = value;
        break;
      case "--provider":
        providerFlag = value;
        break;
      case "--error":
        errorFlag = value;
        break;
      case "--details":
        detailsFlag = value;
        break;
      case "--message":
        messageFlag = value;
        break;
      case "--reset-at":
        resetAtFlag = value;
        break;
      case "--session":
        sessionFlag = value;
        break;
      case "--cwd":
        cwdFlag = value;
        break;
      case "--run-id":
        runIdFlag = value;
        break;
      case "--max-attempts":
        maxAttempts = parsePositiveInt(value, "--max-attempts");
        break;
      default:
        throw new UsageError(`error: unrecognized arguments: ${arg}`);
    }
    i = next;
  }

  const stdinData = readHookStdin(host, noStdin);
  const now = host.now();
  const t3Home = t3HomeDirectory(host.env, t3HomeFlag);

  const sessionId = sessionFlag ?? (typeof stdinData.session_id === "string" ? stdinData.session_id : null);
  const cwd = cwdFlag ?? (typeof stdinData.cwd === "string" ? stdinData.cwd : null);
  const errorName = errorFlag ?? (typeof stdinData.error === "string" ? stdinData.error : "unknown");
  const details =
    detailsFlag ?? (typeof stdinData.error_details === "string" ? stdinData.error_details : null);
  const lastMessage =
    messageFlag ??
    (typeof stdinData.last_assistant_message === "string" ? stdinData.last_assistant_message : null);
  const provider = normalizeProvider(providerFlag ?? "claude");

  let threadId = threadFlag ?? (host.env.T3CODE_THREAD_ID?.trim() || null);
  if (threadId === null && sessionId !== null) {
    threadId = lookupThreadBySessionId(t3Home, sessionId);
  }

  const category = classifyFailure({ error: errorName, details, message: lastMessage });
  const explicitReset = resetAtFlag
    ? parseResetTime(resetAtFlag, now, host.timeZone, { allowBareEpoch: true })
    : null;
  const parsedReset =
    explicitReset ??
    parseResetTime(details, now, host.timeZone) ??
    parseResetTime(lastMessage, now, host.timeZone);

  const initialDelay =
    category === "rate_limit"
      ? parsedReset !== null
        ? Math.max(0, parsedReset.resetAt + RESET_BUFFER_S - now)
        : 60
      : category === "network"
        ? backoffSeconds(1, 30)
        : category === "max_output_tokens"
          ? 15
          : 0;

  mkdirSync(stateDir, { recursive: true });
  const outcome = await withLock(join(stateDir, ".resume.lock"), () => {
    if (threadId === null) {
      appendHistory(stateDir, {
        time: isoUtc(now),
        action: "unresumable",
        reason: "no_t3_thread_desktop_or_cli_gap",
        provider,
        error: errorName,
        category,
        sessionId,
      });
      return {
        action: "unresumable" as const,
        reason: "no_t3_thread_desktop_or_cli_gap",
        entry: null,
      };
    }

    if (category === "non_retryable") {
      appendHistory(stateDir, {
        time: isoUtc(now),
        action: "skipped",
        reason: "non_retryable",
        threadId,
        provider,
        error: errorName,
        category,
      });
      return {
        action: "skipped" as const,
        reason: "non_retryable",
        entry: null,
      };
    }

    const queue = readQueue(stateDir);
    const state = readState(stateDir);
    const candidate: ResumeEntry = {
      id: randomUUID().slice(0, 8),
      threadId,
      provider,
      surface: "t3",
      error: errorName,
      category,
      details,
      resetAt: parsedReset?.resetAt ?? null,
      resetKind: parsedReset?.kind ?? null,
      readyAt: now + initialDelay,
      failedAt: now,
      enqueuedAt: now,
      attempts: 0,
      maxAttempts: category === "max_output_tokens" ? Math.min(maxAttempts, 2) : maxAttempts,
      status: category === "oauth_expired" ? "awaiting_auth" : "queued",
      runId: runIdFlag,
      sessionId,
      cwd,
      lastError: null,
    };
    const res = upsertEntry(queue, candidate, state);
    if (res.action === "exhausted") {
      appendHistory(stateDir, {
        time: isoUtc(now),
        action: "exhausted",
        reason: "max_attempts_reached",
        threadId,
        provider,
        error: errorName,
        category,
      });
      return { action: "exhausted" as const, reason: "max_attempts_reached", entry: null };
    }
    writeQueue(stateDir, queue);
    return { action: res.action, reason: null, entry: res.entry };
  });

  if (jsonOut) {
    host.stdout(
      `${dumps({
        action: outcome.action,
        reason: outcome.reason,
        entry: outcome.entry ? entryToJson(outcome.entry, true) : null,
      })}\n`,
    );
  } else if (outcome.entry) {
    const resetInfo = outcome.entry.resetAt ? ` (reset ${isoUtc(outcome.entry.resetAt)})` : "";
    host.stdout(
      `${outcome.action} ${outcome.entry.provider} thread ${outcome.entry.threadId} [${outcome.entry.category}]${resetInfo}\n`,
    );
  } else {
    host.stdout(`${outcome.action}: ${outcome.reason ?? "ignored"}\n`);
  }
  return 0;
}

interface DrainReport {
  readonly scanned: number;
  readonly sent: readonly {
    readonly threadId: string;
    readonly provider: string;
    readonly category: string;
  }[];
  readonly skipped: readonly { readonly threadId: string; readonly reason: string }[];
  readonly deferred: readonly {
    readonly threadId: string;
    readonly reason: string;
    readonly readyAt: string;
  }[];
  readonly authNotified: readonly string[];
  readonly updated: boolean;
  readonly exhausted: readonly { readonly threadId: string; readonly reason: string }[];
  readonly remaining: number;
}

async function drainOnce(
  opts: {
    readonly stateDir: string;
    readonly t3Home: string;
    readonly explicitT3Home: boolean;
    readonly t3Cli: string | null;
    readonly maxPerDrain: number;
    readonly staggerS: number;
    readonly maxAttempts: number;
    readonly authNotify: string | null;
    readonly scanT3: boolean;
    readonly scanSince: number | null;
    readonly skipPaceCheck: boolean;
    readonly dryRun: boolean;
  },
  host: Host,
): Promise<DrainReport> {
  mkdirSync(opts.stateDir, { recursive: true });

  // Phase 1: Under lock, scan T3 SQLite for newly failed runs and inspect queue state.
  let queue: ResumeEntry[] = [];
  let state: ResumeState = emptyState();
  let scanned = 0;

  await withLock(join(opts.stateDir, ".resume.lock"), () => {
    const now = host.now();
    queue = readQueue(opts.stateDir);
    state = readState(opts.stateDir);

    if (opts.scanT3) {
      if (state.lastScanAt === null && opts.scanSince === null) {
        // Initialize watermark on first run so historical failed threads are not woken up.
        state.lastScanAt = now;
      } else {
        const since = opts.scanSince ?? state.lastScanAt ?? now;
        const failures = scanFailedT3Runs(opts.t3Home, since);
        let maxCompleted = since;
        for (const f of failures) {
          if (f.completedAt > maxCompleted) {
            maxCompleted = f.completedAt;
          }
          if (state.handledRuns[f.runId] !== undefined) {
            continue;
          }
          const category = classifyFailure({
            error: f.failureClass,
            code: f.code,
            details: f.message,
            failureClass: f.failureClass,
          });
          if (category === "non_retryable") {
            state.handledRuns[f.runId] = now;
            continue;
          }
          const parsedReset =
            f.resetAt !== null
              ? { resetAt: f.resetAt, kind: "iso" as const }
              : parseResetTime(f.message, f.completedAt, host.timeZone);
          const initialDelay =
            category === "rate_limit"
              ? parsedReset !== null
                ? Math.max(0, parsedReset.resetAt + RESET_BUFFER_S - f.completedAt)
                : 60
              : category === "network"
                ? backoffSeconds(1, 30)
                : category === "max_output_tokens"
                  ? 15
                  : 0;
          const candidate: ResumeEntry = {
            id: randomUUID().slice(0, 8),
            threadId: f.threadId,
            provider: f.provider,
            surface: "t3",
            error: f.code ?? f.failureClass ?? "failed",
            category,
            details: f.message,
            resetAt: parsedReset?.resetAt ?? null,
            resetKind: parsedReset?.kind ?? null,
            readyAt: f.completedAt + initialDelay,
            failedAt: f.completedAt,
            enqueuedAt: now,
            attempts: 0,
            maxAttempts: category === "max_output_tokens" ? Math.min(opts.maxAttempts, 2) : opts.maxAttempts,
            status: category === "oauth_expired" ? "awaiting_auth" : "queued",
            runId: f.runId,
            sessionId: null,
            cwd: null,
            lastError: null,
          };
          const res = upsertEntry(queue, candidate, state);
          if (res.action === "exhausted") {
            state.handledRuns[f.runId] = now;
            if (!opts.dryRun) {
              appendHistory(opts.stateDir, {
                time: isoUtc(now),
                action: "exhausted",
                reason: "max_attempts_reached",
                threadId: f.threadId,
                provider: f.provider,
                category,
              });
            }
          } else {
            scanned++;
          }
        }
        state.lastScanAt = Math.max(state.lastScanAt ?? 0, maxCompleted);
      }
      if (!opts.dryRun) {
        writeQueue(opts.stateDir, queue);
        writeState(opts.stateDir, state, now);
      }
    }
  });

  // Phase 2: Read provider pacing / auth state outside the resume lock (readSource has its own lock).
  const providersNeeded = new Set(queue.map((e) => e.provider));
  const paceByProvider = new Map<string, ProviderPaceState>();
  for (const provider of providersNeeded) {
    paceByProvider.set(
      provider,
      await readProviderPace(provider, opts.stateDir, host, opts.maxPerDrain, opts.skipPaceCheck),
    );
  }

  const sent: { threadId: string; provider: string; category: string }[] = [];
  const skipped: { threadId: string; reason: string }[] = [];
  const deferred: { threadId: string; reason: string; readyAt: string }[] = [];
  const authNotified: string[] = [];
  const exhausted: { threadId: string; reason: string }[] = [];
  let updatedClaude = false;

  // Phase 3: Evaluate entries, handle OAuth expiry, run claude update when needed, and send paced resumes.
  const sentCountByProvider = new Map<string, number>();

  // First handle OAuth recovery & notifications under lock, and filter skipped entries.
  const readyCandidates: ResumeEntry[] = [];

  await withLock(join(opts.stateDir, ".resume.lock"), () => {
    const now = host.now();
    queue = readQueue(opts.stateDir);
    state = readState(opts.stateDir);

    // Promote awaiting_auth entries only when a fresh provider reading strictly after the failure succeeds.
    for (const [provider, pace] of paceByProvider) {
      if (!pace.authFailed && pace.observedAt !== null && (provider === "claude" || provider === "codex")) {
        let promotedAny = false;
        let stillAwaiting = false;
        for (const e of queue) {
          if (e.provider === provider && e.status === "awaiting_auth") {
            if (pace.observedAt > e.failedAt + 5) {
              e.status = "queued";
              e.readyAt = now;
              promotedAny = true;
            } else {
              stillAwaiting = true;
            }
          }
        }
        if (promotedAny && !stillAwaiting && !opts.dryRun) {
          clearPendingAuth(opts.stateDir, provider);
        }
      }
    }

    // Group OAuth-expired entries per provider so we notify once per provider, never in chat.
    const authThreadsByProvider = new Map<string, { threads: string[]; signInUrl: string | null }>();
    const kept: ResumeEntry[] = [];

    for (const entry of queue) {
      if (entry.threadId === null) {
        skipped.push({ threadId: "(non-t3)", reason: "no_t3_thread_desktop_or_cli_gap" });
        if (!opts.dryRun) {
          appendHistory(opts.stateDir, {
            time: isoUtc(now),
            action: "unresumable",
            reason: "no_t3_thread_desktop_or_cli_gap",
            provider: entry.provider,
            error: entry.error,
          });
        }
        continue;
      }

      // Check T3 thread state: skip if archived/deleted, running, already resumed, or user posted.
      const inspection = inspectT3ThreadState(
        opts.t3Home,
        opts.explicitT3Home,
        entry.threadId,
        entry.failedAt,
        entry.runId,
        opts.t3Cli,
        host,
      );
      if (inspection.action === "skip") {
        skipped.push({ threadId: entry.threadId, reason: inspection.reason });
        if (entry.runId) {
          state.handledRuns[entry.runId] = now;
        }
        if (!opts.dryRun) {
          appendHistory(opts.stateDir, {
            time: isoUtc(now),
            action: "skipped",
            reason: inspection.reason,
            threadId: entry.threadId,
            provider: entry.provider,
            category: entry.category,
          });
        }
        continue;
      }

      const pace = paceByProvider.get(entry.provider);
      if (entry.status === "awaiting_auth" || pace?.authFailed) {
        entry.status = "awaiting_auth";
        const bucket = authThreadsByProvider.get(entry.provider) ?? { threads: [], signInUrl: null };
        bucket.threads.push(entry.threadId);
        const foundUrl = extractSignInUrl(entry.details) ?? pace?.signInUrl ?? null;
        if (foundUrl !== null && bucket.signInUrl === null) {
          bucket.signInUrl = foundUrl;
        }
        authThreadsByProvider.set(entry.provider, bucket);
        kept.push(entry);
        deferred.push({
          threadId: entry.threadId,
          reason: "awaiting_oauth_signin",
          readyAt: isoUtc(now),
        });
        continue;
      }

      kept.push(entry);
      readyCandidates.push(entry);
    }

    for (const [provider, bucket] of authThreadsByProvider) {
      const existing = readPendingAuth(opts.stateDir, provider);
      const mergedThreads = [...new Set([...(existing?.threadIds ?? []), ...bucket.threads])];
      const record: PendingAuthRecord = {
        provider,
        threadIds: mergedThreads,
        signInUrl: bucket.signInUrl ?? existing?.signInUrl ?? null,
        detectedAt: existing?.detectedAt ?? now,
        notifiedAt: existing?.notifiedAt ?? null,
      };
      if (!opts.dryRun) {
        const filePath = writePendingAuth(opts.stateDir, record);
        if (record.notifiedAt === null && opts.authNotify !== null) {
          const notifyRes = runAuthNotify(opts.authNotify, filePath, host);
          if (notifyRes.ok) {
            record.notifiedAt = now;
            writePendingAuth(opts.stateDir, record);
            authNotified.push(provider);
            appendHistory(opts.stateDir, {
              time: isoUtc(now),
              action: "auth_notified",
              provider,
              threadCount: mergedThreads.length,
            });
          } else {
            host.stderr(
              `agent-pace resume: auth-notify failed for ${provider}: ${notifyRes.detail ?? "error"}\n`,
            );
          }
        }
      }
    }

    if (!opts.dryRun) {
      writeQueue(opts.stateDir, kept);
      writeState(opts.stateDir, state, now);
    }
  });

  // Sort ready candidates FIFO by readyAt then failedAt.
  readyCandidates.sort((a, b) => a.readyAt - b.readyAt || a.failedAt - b.failedAt);

  // Process candidates one at a time, releasing lock during stagger sleeps.
  for (const candidate of readyCandidates) {
    if (candidate.threadId === null) {
      continue;
    }
    const pace = paceByProvider.get(candidate.provider) ?? {
      atLimit: false,
      poolReadyAt: null,
      allowedBatch: opts.maxPerDrain,
      authFailed: false,
      authDetail: null,
      signInUrl: null,
      observedAt: null,
    };

    const nowBefore = host.now();
    const effectiveReadyAt = Math.max(
      candidate.readyAt,
      candidate.resetAt !== null ? candidate.resetAt + RESET_BUFFER_S : 0,
      pace.atLimit ? (pace.poolReadyAt !== null ? pace.poolReadyAt + RESET_BUFFER_S : nowBefore + 60) : 0,
    );

    if (effectiveReadyAt > nowBefore) {
      deferred.push({
        threadId: candidate.threadId,
        reason: pace.atLimit
          ? "provider_at_limit"
          : candidate.category === "rate_limit"
            ? "waiting_for_reset"
            : "waiting_for_backoff",
        readyAt: isoUtc(effectiveReadyAt),
      });
      continue;
    }

    const alreadySentForProvider = sentCountByProvider.get(candidate.provider) ?? 0;
    if (alreadySentForProvider >= pace.allowedBatch) {
      deferred.push({
        threadId: candidate.threadId,
        reason: pace.allowedBatch === 0 ? "no_lane_headroom" : "paced_batch_limit",
        readyAt: isoUtc(nowBefore + Math.max(opts.staggerS, 30)),
      });
      continue;
    }

    // Enforce inter-send stagger across both earlier drains and earlier items in this drain.
    const lastSent = state.lastSentAt[candidate.provider];
    if (opts.staggerS > 0 && lastSent !== undefined && nowBefore - lastSent < opts.staggerS) {
      const waitS = opts.staggerS - (nowBefore - lastSent);
      if (alreadySentForProvider > 0 && !opts.dryRun) {
        await host.sleep(waitS);
      } else {
        deferred.push({
          threadId: candidate.threadId,
          reason: "paced_stagger",
          readyAt: isoUtc(lastSent + opts.staggerS),
        });
        continue;
      }
    }

    if (opts.dryRun) {
      sent.push({
        threadId: candidate.threadId,
        provider: candidate.provider,
        category: candidate.category,
      });
      sentCountByProvider.set(candidate.provider, alreadySentForProvider + 1);
      state.lastSentAt[candidate.provider] = host.now();
      continue;
    }

    // Client-version error: run `claude update` before resuming.
    if (candidate.category === "client_version" && candidate.provider === "claude") {
      const nowForUpdate = host.now();
      if (state.lastUpdateAt === null || nowForUpdate - state.lastUpdateAt >= UPDATE_COOLDOWN_S) {
        const updateRes = runClaudeUpdate(host);
        if (!updateRes.ok) {
          await withLock(join(opts.stateDir, ".resume.lock"), () => {
            const q = readQueue(opts.stateDir);
            const st = readState(opts.stateDir);
            const idx = q.findIndex((e) => e.id === candidate.id);
            if (idx >= 0) {
              const target = q[idx] as ResumeEntry;
              target.attempts += 1;
              target.lastError = updateRes.detail;
              if (target.attempts >= target.maxAttempts) {
                q.splice(idx, 1);
                exhausted.push({
                  threadId: candidate.threadId as string,
                  reason: updateRes.detail ?? "update failed",
                });
                appendHistory(opts.stateDir, {
                  time: isoUtc(nowForUpdate),
                  action: "exhausted",
                  threadId: candidate.threadId,
                  provider: candidate.provider,
                  reason: updateRes.detail ?? "claude update failed",
                });
              } else {
                target.readyAt = nowForUpdate + backoffSeconds(target.attempts, 60);
                deferred.push({
                  threadId: candidate.threadId as string,
                  reason: "claude_update_failed",
                  readyAt: isoUtc(target.readyAt),
                });
              }
              writeQueue(opts.stateDir, q);
              writeState(opts.stateDir, st, nowForUpdate);
            }
          });
          continue;
        }
        updatedClaude = true;
        state.lastUpdateAt = nowForUpdate;
        appendHistory(opts.stateDir, {
          time: isoUtc(nowForUpdate),
          action: "update_ran",
          provider: "claude",
          threadId: candidate.threadId,
        });
      }
    }

    if (opts.t3Cli === null) {
      deferred.push({
        threadId: candidate.threadId,
        reason: "t3_cli_not_found",
        readyAt: isoUtc(host.now() + 60),
      });
      continue;
    }

    // Re-verify right before send (in case user posted during stagger sleep).
    const finalCheck = inspectT3ThreadState(
      opts.t3Home,
      opts.explicitT3Home,
      candidate.threadId,
      candidate.failedAt,
      candidate.runId,
      opts.t3Cli,
      host,
    );
    if (finalCheck.action === "skip") {
      await withLock(join(opts.stateDir, ".resume.lock"), () => {
        const nowSkip = host.now();
        const q = readQueue(opts.stateDir).filter((e) => e.id !== candidate.id);
        const st = readState(opts.stateDir);
        if (candidate.runId) {
          st.handledRuns[candidate.runId] = nowSkip;
        }
        writeQueue(opts.stateDir, q);
        writeState(opts.stateDir, st, nowSkip);
        appendHistory(opts.stateDir, {
          time: isoUtc(nowSkip),
          action: "skipped",
          reason: finalCheck.reason,
          threadId: candidate.threadId,
          provider: candidate.provider,
          category: candidate.category,
        });
      });
      skipped.push({ threadId: candidate.threadId, reason: finalCheck.reason });
      continue;
    }

    const message = formatResumeMessage(candidate.category, candidate.id);
    const sendRes = sendT3Resume(
      opts.t3Cli,
      opts.t3Home,
      opts.explicitT3Home,
      candidate.threadId,
      message,
      host,
    );

    const nowAfter = host.now();
    await withLock(join(opts.stateDir, ".resume.lock"), () => {
      const q = readQueue(opts.stateDir);
      const st = readState(opts.stateDir);
      st.lastUpdateAt = state.lastUpdateAt;
      const idx = q.findIndex((e) => e.id === candidate.id);
      if (sendRes.ok) {
        if (idx >= 0) {
          q.splice(idx, 1);
        }
        st.lastSentAt[candidate.provider] = nowAfter;
        state.lastSentAt[candidate.provider] = nowAfter;
        if (candidate.runId) {
          st.handledRuns[candidate.runId] = nowAfter;
        }
        st.threadBackoff[candidate.threadId as string] = {
          attempts: candidate.attempts + 1,
          updatedAt: nowAfter,
        };
        sent.push({
          threadId: candidate.threadId as string,
          provider: candidate.provider,
          category: candidate.category,
        });
        sentCountByProvider.set(candidate.provider, alreadySentForProvider + 1);
        appendHistory(opts.stateDir, {
          time: isoUtc(nowAfter),
          action: "sent",
          threadId: candidate.threadId,
          provider: candidate.provider,
          category: candidate.category,
          error: candidate.error,
          resetAt: isoOrNull(candidate.resetAt),
          resetKind: candidate.resetKind,
          attempt: candidate.attempts + 1,
        });
      } else if (idx >= 0) {
        const target = q[idx] as ResumeEntry;
        target.attempts += 1;
        target.lastError = sendRes.detail;
        if (target.attempts >= target.maxAttempts) {
          q.splice(idx, 1);
          exhausted.push({
            threadId: candidate.threadId as string,
            reason: sendRes.detail ?? "t3 thread send failed",
          });
          appendHistory(opts.stateDir, {
            time: isoUtc(nowAfter),
            action: "exhausted",
            threadId: candidate.threadId,
            provider: candidate.provider,
            reason: sendRes.detail ?? "t3 thread send failed",
          });
        } else {
          target.readyAt = nowAfter + backoffSeconds(target.attempts, 30);
          deferred.push({
            threadId: candidate.threadId as string,
            reason: "send_failed_backoff",
            readyAt: isoUtc(target.readyAt),
          });
        }
      }
      writeQueue(opts.stateDir, q);
      writeState(opts.stateDir, st, nowAfter);
    });
  }

  const remaining = readQueue(opts.stateDir).length;
  return {
    scanned,
    sent,
    skipped,
    deferred,
    authNotified,
    updated: updatedClaude,
    exhausted,
    remaining,
  };
}

function renderDrainReport(report: DrainReport): string {
  const parts: string[] = [];
  if (report.scanned > 0) {
    parts.push(`scanned ${numberText(report.scanned)}`);
  }
  parts.push(`sent ${numberText(report.sent.length)}`);
  if (report.skipped.length > 0) {
    parts.push(`skipped ${numberText(report.skipped.length)}`);
  }
  if (report.deferred.length > 0) {
    parts.push(`deferred ${numberText(report.deferred.length)}`);
  }
  if (report.authNotified.length > 0) {
    parts.push(`auth-notified ${report.authNotified.join(",")}`);
  }
  if (report.updated) {
    parts.push("updated claude");
  }
  if (report.exhausted.length > 0) {
    parts.push(`exhausted ${numberText(report.exhausted.length)}`);
  }
  parts.push(`remaining ${numberText(report.remaining)}`);
  return `agent-pace resume: ${parts.join(", ")}\n`;
}

async function runDrain(argv: readonly string[], prog: string, host: Host): Promise<number> {
  let stateDir = defaultStateDirectory(host.env);
  let t3HomeFlag: string | null = null;
  let t3CliFlag: string | null = null;
  let maxPerDrain = DEFAULT_MAX_PER_DRAIN;
  let staggerS = DEFAULT_STAGGER_S;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let authNotify: string | null = null;
  let scanT3 = true;
  let scanSinceRaw: string | null = null;
  let skipPaceCheck = false;
  let dryRun = false;
  let watch = false;
  let intervalS = DEFAULT_INTERVAL_S;
  let jsonOut = false;

  for (let i = 0; i < argv.length; ) {
    const arg = argv[i] ?? "";
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name === "-h" || name === "--help") {
      host.stdout(drainHelp(prog));
      return 0;
    }
    if (name === "--no-scan-t3") {
      scanT3 = false;
      i++;
      continue;
    }
    if (name === "--skip-pace-check") {
      skipPaceCheck = true;
      i++;
      continue;
    }
    if (name === "--dry-run") {
      dryRun = true;
      i++;
      continue;
    }
    if (name === "--watch") {
      watch = true;
      i++;
      continue;
    }
    if (name === "--json") {
      jsonOut = true;
      i++;
      continue;
    }
    const { value, next } = takeFlagValue(argv, i, name);
    switch (name) {
      case "--state":
        stateDir = value;
        break;
      case "--t3-home":
        t3HomeFlag = value;
        break;
      case "--t3-cli":
        t3CliFlag = value;
        break;
      case "--max-per-drain":
        maxPerDrain = parsePositiveInt(value, "--max-per-drain");
        break;
      case "--stagger":
        staggerS = parseNonNegativeFloat(value, "--stagger");
        break;
      case "--max-attempts":
        maxAttempts = parsePositiveInt(value, "--max-attempts");
        break;
      case "--auth-notify":
        authNotify = value;
        break;
      case "--scan-since":
        scanSinceRaw = value;
        break;
      case "--interval":
        intervalS = parseNonNegativeInt(value, "--interval");
        break;
      default:
        throw new UsageError(`error: unrecognized arguments: ${arg}`);
    }
    i = next;
  }

  let scanSince: number | null = null;
  if (scanSinceRaw !== null) {
    const parsed = parseResetTime(scanSinceRaw, host.now(), host.timeZone, { allowBareEpoch: true });
    if (parsed === null) {
      throw new UsageError(`error: argument --scan-since: invalid timestamp: ${stringRepr(scanSinceRaw)}`);
    }
    scanSince = parsed.resetAt;
  }

  const t3Home = t3HomeDirectory(host.env, t3HomeFlag);
  const explicitT3Home = t3HomeFlag !== null || Boolean(host.env.T3CODE_HOME);
  const t3Cli = resolveT3Cli(host, t3CliFlag);

  for (;;) {
    const report = await drainOnce(
      {
        stateDir,
        t3Home,
        explicitT3Home,
        t3Cli,
        maxPerDrain,
        staggerS,
        maxAttempts,
        authNotify,
        scanT3,
        scanSince,
        skipPaceCheck,
        dryRun,
      },
      host,
    );
    // Only apply explicit --scan-since on the first tick in --watch mode.
    scanSince = null;
    if (jsonOut) {
      host.stdout(
        `${dumps({
          scanned: report.scanned,
          sent: report.sent,
          skipped: report.skipped,
          deferred: report.deferred,
          auth_notified: report.authNotified,
          updated: report.updated,
          exhausted: report.exhausted,
          remaining: report.remaining,
        })}\n`,
      );
    } else {
      host.stdout(renderDrainReport(report));
    }
    if (!watch) {
      return 0;
    }
    await host.sleep(intervalS);
  }
}

async function runStatus(argv: readonly string[], prog: string, host: Host): Promise<number> {
  let stateDir = defaultStateDirectory(host.env);
  let jsonOut = false;

  for (let i = 0; i < argv.length; ) {
    const arg = argv[i] ?? "";
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name === "-h" || name === "--help") {
      host.stdout(statusHelp(prog));
      return 0;
    }
    if (name === "--json") {
      jsonOut = true;
      i++;
      continue;
    }
    const { value, next } = takeFlagValue(argv, i, name);
    if (name === "--state") {
      stateDir = value;
    } else {
      throw new UsageError(`error: unrecognized arguments: ${arg}`);
    }
    i = next;
  }

  const queue = readQueue(stateDir);
  const state = readState(stateDir);
  const pendingAuth = listPendingAuth(stateDir).map((p) => ({
    provider: p.provider,
    threadIds: p.threadIds,
    hasSignInUrl: p.signInUrl !== null,
    detectedAt: isoUtc(p.detectedAt),
    notifiedAt: isoOrNull(p.notifiedAt),
  }));

  if (jsonOut) {
    host.stdout(
      `${dumps({
        queued: queue.map((e) => entryToJson(e, true)),
        pending_auth: pendingAuth,
        last_scan_at: isoOrNull(state.lastScanAt),
      })}\n`,
    );
    return 0;
  }

  if (queue.length === 0 && pendingAuth.length === 0) {
    host.stdout("agent-pace resume: queue is empty\n");
    return 0;
  }
  host.stdout(`agent-pace resume: ${numberText(queue.length)} queued\n`);
  for (const e of queue) {
    host.stdout(
      `  ${e.provider} ${e.threadId ?? "(non-t3)"} [${e.category}] status=${e.status} ready=${isoUtc(e.readyAt)} attempts=${numberText(e.attempts)}/${numberText(e.maxAttempts)}\n`,
    );
  }
  for (const p of pendingAuth) {
    host.stdout(
      `  auth pending: ${p.provider} (${numberText(p.threadIds.length)} thread(s), notified=${p.notifiedAt ?? "no"})\n`,
    );
  }
  return 0;
}

async function runClear(argv: readonly string[], prog: string, host: Host): Promise<number> {
  let stateDir = defaultStateDirectory(host.env);
  let threadId: string | null = null;
  let clearAll = false;
  let jsonOut = false;

  for (let i = 0; i < argv.length; ) {
    const arg = argv[i] ?? "";
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (name === "-h" || name === "--help") {
      host.stdout(clearHelp(prog));
      return 0;
    }
    if (name === "--all") {
      clearAll = true;
      i++;
      continue;
    }
    if (name === "--json") {
      jsonOut = true;
      i++;
      continue;
    }
    const { value, next } = takeFlagValue(argv, i, name);
    if (name === "--state") {
      stateDir = value;
    } else if (name === "--thread") {
      threadId = value;
    } else {
      throw new UsageError(`error: unrecognized arguments: ${arg}`);
    }
    i = next;
  }

  if (!clearAll && threadId === null) {
    throw new UsageError("error: pass --thread ID or --all");
  }

  mkdirSync(stateDir, { recursive: true });
  const removed = await withLock(join(stateDir, ".resume.lock"), () => {
    const queue = readQueue(stateDir);
    const kept = clearAll ? [] : queue.filter((e) => e.threadId !== threadId);
    const count = queue.length - kept.length;
    writeQueue(stateDir, kept);
    return count;
  });

  if (jsonOut) {
    host.stdout(`${dumps({ removed })}\n`);
  } else {
    host.stdout(`agent-pace resume: removed ${numberText(removed)} entry(s)\n`);
  }
  return 0;
}

export async function resumeMain(argv: readonly string[], prog: string, host: Host): Promise<number> {
  const sub = argv[0];
  if (sub === undefined || sub === "-h" || sub === "--help") {
    host.stdout(rootHelp(prog));
    return sub === undefined ? 2 : 0;
  }
  try {
    if (sub === "enqueue") {
      return await runEnqueue(argv.slice(1), prog, host);
    }
    if (sub === "drain") {
      return await runDrain(argv.slice(1), prog, host);
    }
    if (sub === "status") {
      return await runStatus(argv.slice(1), prog, host);
    }
    if (sub === "clear") {
      return await runClear(argv.slice(1), prog, host);
    }
    host.stderr(
      `${prog}: error: invalid choice: ${stringRepr(sub)} (choose from 'enqueue', 'drain', 'status', 'clear')\n`,
    );
    return 2;
  } catch (error) {
    if (error instanceof UsageError) {
      host.stderr(`${prog}: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}
