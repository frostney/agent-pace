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
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { defaultPaceOptions } from "./arguments.ts";
import { creditsOf, laneSupply, type WindowAssessment } from "./assess.ts";
import { RateLimited, survivableErrorText } from "./errors.ts";
import { withLock } from "./file-lock.ts";
import { commandLine, defaultStateDirectory, type Host } from "./host.ts";
import { inPool } from "./hub.ts";
import { numberText, parseFloatText, parseIntText, stringRepr } from "./python-format.ts";
import { dumps, float, isRecord, type Json, type JsonObject } from "./python-json.ts";
import { assessReading, readSource } from "./readings.ts";
import {
  backoffSeconds,
  classifyFailure,
  extractSignInUrl,
  formatResumeMessage,
  isValidCategory,
  isValidResetKind,
  parseResetTime,
  parseSinceTime,
  type ResetKind,
  type ResumeCategory,
  redactUrls,
} from "./resume-parse.ts";
import {
  inspectT3ThreadState,
  inspectViaSqlite,
  lookupThreadBySessionId,
  normalizeProvider,
  readT3AutoResumeEnabled,
  resolveT3Cli,
  scanFailedT3Runs,
  sendT3Resume,
  t3HomeDirectory,
} from "./resume-t3.ts";
import { shellWords } from "./shell-words.ts";
import { isoOrNull, isoUtc } from "./time-format.ts";
import type { ReadingWithLanes, Source } from "./usage.ts";

const DEFAULT_MAX_PER_DRAIN = 2;
const DEFAULT_STAGGER_S = 30;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_INTERVAL_S = 60;
const RESET_BUFFER_S = 5;
const UPDATE_COOLDOWN_S = 300;
const CLAIM_TTL_S = 300;
const HANDLED_RUN_TTL_S = 7 * 86400;
const THREAD_BACKOFF_TTL_S = 3600;
const AUTH_UNOBSERVED_WAIT_S = 300;
const AUTH_RETRY_FALLBACK_S = 1800;
const AUTH_NOTIFY_COOLDOWN_S = 6 * 3600;
const T3_ARM_GRACE_S = 30;
const HISTORY_LIMIT_BYTES = 5 * 1024 * 1024;

export interface ResumeEntry {
  readonly id: string;
  readonly threadId: string;
  readonly provider: string;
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
  sendingAt: number | null;
}

interface ThreadBackoffRecord {
  readonly attempts: number;
  readonly updatedAt: number;
}

interface ResumeState {
  lastScanAt: number | null;
  lastSentAtGlobal: number | null;
  lastSentAt: Record<string, number>;
  lastUpdateAt: number | null;
  lastUpdateOk: boolean;
  lastAuthNotifiedAt: Record<string, number>;
  handledRuns: Record<string, number>;
  threadBackoff: Record<string, ThreadBackoffRecord>;
}

interface PendingAuthRecord {
  readonly provider: string;
  readonly threadIds: string[];
  readonly signInUrl: string | null;
  readonly detectedAt: number;
  notifiedAt: number | null;
  authFailedObserved: boolean;
}

interface ProviderPaceState {
  readonly atLimit: boolean;
  readonly poolReadyAt: number | null;
  readonly allowedBatch: number;
  readonly authFailed: boolean;
  readonly signInUrl: string | null;
  readonly observedAt: number | null;
  readonly hasCredentialProbe: boolean;
}

const emptyState = (): ResumeState => ({
  lastScanAt: null,
  lastSentAtGlobal: null,
  lastSentAt: {},
  lastUpdateAt: null,
  lastUpdateOk: true,
  lastAuthNotifiedAt: {},
  handledRuns: {},
  threadBackoff: {},
});

const openPace = (allowedBatch: number, overrides: Partial<ProviderPaceState> = {}): ProviderPaceState => ({
  atLimit: false,
  poolReadyAt: null,
  allowedBatch,
  authFailed: false,
  signInUrl: null,
  observedAt: null,
  hasCredentialProbe: false,
  ...overrides,
});

const queuePath = (stateDir: string) => join(stateDir, "resume-queue.json");
const statePath = (stateDir: string) => join(stateDir, "resume-state.json");
const historyPath = (stateDir: string) => join(stateDir, "resume-history.jsonl");
const pendingAuthDir = (stateDir: string) => join(stateDir, "pending-auth");

function pendingAuthPath(stateDir: string, provider: string): string {
  const safe = provider.replace(/[^A-Za-z0-9_.-]/g, "_") || "unknown";
  return join(pendingAuthDir(stateDir), `${safe}.json`);
}

function withResumeLock<T>(stateDir: string, body: () => Promise<T> | T): Promise<T> {
  mkdirSync(stateDir, { recursive: true });
  return withLock(join(stateDir, ".resume.lock"), body);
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
  try {
    if (existsSync(path) && statSync(path).size >= HISTORY_LIMIT_BYTES) {
      renameSync(path, `${path}.1`);
    }
  } catch {
    // rotation is best-effort
  }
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
      if (
        !isRecord(item) ||
        typeof item.id !== "string" ||
        typeof item.threadId !== "string" ||
        !item.threadId ||
        typeof item.provider !== "string"
      ) {
        continue;
      }
      const category: ResumeCategory = isValidCategory(item.category) ? item.category : "network";
      const resetKind: ResetKind | null = isValidResetKind(item.resetKind) ? item.resetKind : null;
      out.push({
        id: item.id,
        threadId: item.threadId,
        provider: item.provider,
        error: typeof item.error === "string" ? item.error : "unknown",
        category,
        details: typeof item.details === "string" ? item.details : null,
        resetAt: typeof item.resetAt === "number" ? item.resetAt : null,
        resetKind,
        readyAt: typeof item.readyAt === "number" ? item.readyAt : 0,
        failedAt: typeof item.failedAt === "number" ? item.failedAt : 0,
        enqueuedAt: typeof item.enqueuedAt === "number" ? item.enqueuedAt : 0,
        attempts: typeof item.attempts === "number" ? item.attempts : 0,
        maxAttempts: typeof item.maxAttempts === "number" ? item.maxAttempts : DEFAULT_MAX_ATTEMPTS,
        status: item.status === "awaiting_auth" ? "awaiting_auth" : "queued",
        runId: typeof item.runId === "string" ? item.runId : null,
        sessionId: typeof item.sessionId === "string" ? item.sessionId : null,
        sendingAt: typeof item.sendingAt === "number" ? item.sendingAt : null,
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
    error: e.error,
    category: e.category,
    details: redact ? redactUrls(e.details) : e.details,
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
    sendingAt: float(e.sendingAt),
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
    const lastAuthNotifiedAt: Record<string, number> = {};
    if (isRecord(raw.lastAuthNotifiedAt)) {
      for (const [k, v] of Object.entries(raw.lastAuthNotifiedAt)) {
        if (typeof v === "number") {
          lastAuthNotifiedAt[k] = v;
        }
      }
    }
    return {
      lastScanAt: typeof raw.lastScanAt === "number" ? raw.lastScanAt : null,
      lastSentAtGlobal: typeof raw.lastSentAtGlobal === "number" ? raw.lastSentAtGlobal : null,
      lastSentAt,
      lastUpdateAt: typeof raw.lastUpdateAt === "number" ? raw.lastUpdateAt : null,
      lastUpdateOk: raw.lastUpdateOk !== false,
      lastAuthNotifiedAt,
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
  const lastAuthNotifiedAt: Record<string, Json> = {};
  for (const [k, v] of Object.entries(state.lastAuthNotifiedAt)) {
    if (now - v <= AUTH_NOTIFY_COOLDOWN_S) {
      lastAuthNotifiedAt[k] = float(v);
    }
  }
  const payload: JsonObject = {
    lastScanAt: float(state.lastScanAt),
    lastSentAtGlobal: float(state.lastSentAtGlobal),
    lastSentAt,
    lastUpdateAt: float(state.lastUpdateAt),
    lastUpdateOk: state.lastUpdateOk,
    lastAuthNotifiedAt,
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
      authFailedObserved: raw.authFailedObserved === true,
    };
  } catch {
    return null;
  }
}

function writePendingAuth(stateDir: string, record: PendingAuthRecord): string {
  const dir = pendingAuthDir(stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore on filesystems without POSIX chmod
  }
  const path = pendingAuthPath(stateDir, record.provider);
  const payload: JsonObject = {
    provider: record.provider,
    threadIds: record.threadIds,
    signInUrl: record.signInUrl,
    detectedAt: float(record.detectedAt),
    notifiedAt: float(record.notifiedAt),
    authFailedObserved: record.authFailedObserved,
  };
  writePrivateAtomic(path, `${dumps(payload)}\n`);
  return path;
}

function clearPendingAuth(stateDir: string, provider: string): void {
  rmSync(pendingAuthPath(stateDir, provider), { force: true });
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
    const rec = readPendingAuth(stateDir, name.slice(0, -5));
    if (rec !== null) {
      out.push(rec);
    }
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

function initialDelayFor(category: ResumeCategory, resetAt: number | null, baseTime: number): number {
  if (category === "rate_limit") {
    return resetAt !== null ? Math.max(0, resetAt + RESET_BUFFER_S - baseTime) : 60;
  }
  if (category === "network") {
    return backoffSeconds(1, 30);
  }
  if (category === "max_output_tokens") {
    return 15;
  }
  return 0;
}

function newEntry(input: {
  readonly threadId: string;
  readonly provider: string;
  readonly error: string;
  readonly category: ResumeCategory;
  readonly details: string | null;
  readonly resetAt: number | null;
  readonly resetKind: ResetKind | null;
  readonly failedAt: number;
  readonly enqueuedAt: number;
  readonly maxAttempts: number;
  readonly runId: string | null;
  readonly sessionId: string | null;
}): ResumeEntry {
  const delay = initialDelayFor(input.category, input.resetAt, input.failedAt);
  return {
    id: randomUUID().slice(0, 8),
    threadId: input.threadId,
    provider: input.provider,
    error: input.error,
    category: input.category,
    details: input.details,
    resetAt: input.resetAt,
    resetKind: input.resetKind,
    readyAt: input.failedAt + delay,
    failedAt: input.failedAt,
    enqueuedAt: input.enqueuedAt,
    attempts: 0,
    maxAttempts: input.category === "max_output_tokens" ? Math.min(input.maxAttempts, 2) : input.maxAttempts,
    status: input.category === "oauth_expired" ? "awaiting_auth" : "queued",
    runId: input.runId,
    sessionId: input.sessionId,
    sendingAt: null,
  };
}

function assessProviderFromReading(
  reading: ReadingWithLanes,
  assessments: readonly WindowAssessment[],
  now: number,
  maxPerDrain: number,
): ProviderPaceState {
  const observedAt = reading.pool?.observedAt ?? reading.windows[0]?.observedAt ?? null;
  if (reading.pool) {
    const activeAccounts = reading.pool.accounts.filter(inPool);
    if (activeAccounts.length > 0 && activeAccounts.every((a) => a.coolingDown)) {
      const untils = activeAccounts
        .map((a) => a.coolingUntil)
        .filter((t): t is number => t !== null && t > now);
      return openPace(0, {
        atLimit: true,
        poolReadyAt: untils.length > 0 ? Math.min(...untils) : now + 60,
        observedAt,
        hasCredentialProbe: true,
      });
    }
  }

  const credits = creditsOf(assessments);
  const creditsServing = credits?.drawing === true && (credits.left === null || credits.left > 0);
  const fullBlocking = assessments.filter((a) => !a.othersServe && a.used >= 100);
  if (fullBlocking.length > 0 && !creditsServing) {
    const windowByName = new Map(reading.windows.map((w) => [w.name, w]));
    let latestReset: number | null = null;
    for (const a of fullBlocking) {
      const resetEpoch = windowByName.get(a.window)?.resetsAt ?? null;
      if (resetEpoch !== null && (latestReset === null || resetEpoch > latestReset)) {
        latestReset = resetEpoch;
      }
    }
    return openPace(0, {
      atLimit: true,
      poolReadyAt: latestReset,
      observedAt,
      hasCredentialProbe: true,
    });
  }

  const [headroom] = laneSupply(assessments);
  const activeLanes = reading.lanes.active;
  let allowedBatch: number;
  if (headroom === null) {
    allowedBatch = Math.min(maxPerDrain, 2);
  } else if (headroom > 0) {
    allowedBatch = Math.min(maxPerDrain, Math.max(1, Math.floor(headroom)));
  } else {
    allowedBatch = activeLanes === 0 ? 1 : 0;
  }

  return openPace(allowedBatch, { observedAt, hasCredentialProbe: true });
}

const AUTH_ERROR_RE =
  /\b(?:token rejected|expired\?|unauthorized|http\s+401|\b401\b|not signed in|authentication_failed|oauth\s+token\b[^.\n]{0,30}\bexpired|credentials?\b[^.\n]{0,30}\b(?:expired|invalid|missing|rejected))\b/i;

async function readProviderPace(
  provider: string,
  stateDir: string,
  host: Host,
  maxPerDrain: number,
  skipPaceCheck: boolean,
): Promise<ProviderPaceState> {
  if (skipPaceCheck || (provider !== "claude" && provider !== "codex")) {
    return openPace(maxPerDrain);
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
      return openPace(0, { atLimit: true, poolReadyAt: now + retry, hasCredentialProbe: true });
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (AUTH_ERROR_RE.test(msg)) {
      return openPace(0, {
        authFailed: true,
        signInUrl: extractSignInUrl(msg),
        hasCredentialProbe: true,
      });
    }
    return openPace(maxPerDrain, { hasCredentialProbe: true });
  }
}

function spawnCaptured(
  name: string,
  args: readonly string[],
  timeoutMs: number,
  label: string,
  host: Host,
): { ok: boolean; detail: string | null } {
  const line = commandLine(name, args, host);
  if (line === null) {
    return { ok: false, detail: `${label}: ${stringRepr(name)} not found on PATH` };
  }
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync(line.cmd, {
      ...line.options,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: redactUrls(`${label} failed to start: ${msg}`) };
  }
  if (result.exitedDueToTimeout) {
    return { ok: false, detail: `${label} timed out after ${numberText(timeoutMs / 1000)}s` };
  }
  if (result.exitCode !== 0) {
    const err =
      (result.stderr?.toString("utf8") ?? "").trim() || (result.stdout?.toString("utf8") ?? "").trim();
    return {
      ok: false,
      detail: redactUrls(err || `${label} exited ${numberText(result.exitCode ?? 1)}`),
    };
  }
  return { ok: true, detail: null };
}

function runAuthNotify(
  command: string,
  authFilePath: string,
  host: Host,
): { ok: boolean; detail: string | null } {
  const words = shellWords(command);
  const name = words[0];
  if (name === undefined) {
    return { ok: false, detail: "auth-notify command is empty" };
  }
  return spawnCaptured(name, [...words.slice(1), authFilePath], 30_000, "auth-notify", host);
}

const runClaudeUpdate = (host: Host) => spawnCaptured("claude", ["update"], 120_000, "claude update", host);

// Table-driven option parsing modelled on parseHubArgs.
interface OptionDef {
  readonly flag: string;
  readonly kind: "bool" | "value";
}

type ParsedFlags =
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ok"; readonly flags: Record<string, string | boolean> };

function parseFlags(argv: readonly string[], defs: readonly OptionDef[]): ParsedFlags {
  const byFlag = new Map<string, OptionDef>(defs.map((d) => [d.flag, d]));
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "-h" || arg === "--help") {
      return { kind: "help" };
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const def = byFlag.get(name);
    if (def === undefined) {
      return { kind: "error", message: `unrecognized arguments: ${arg}` };
    }
    if (def.kind === "bool") {
      if (eq >= 0) {
        return {
          kind: "error",
          message: `argument ${name}: ignored explicit argument ${stringRepr(arg.slice(eq + 1))}`,
        };
      }
      out[name] = true;
      continue;
    }
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (value === undefined) {
      return { kind: "error", message: `argument ${name}: expected one argument` };
    }
    out[name] = value;
  }
  return { kind: "ok", flags: out };
}

const strFlag = (flags: Record<string, string | boolean>, name: string): string | null =>
  typeof flags[name] === "string" ? (flags[name] as string) : null;

const boolFlag = (flags: Record<string, string | boolean>, name: string): boolean => flags[name] === true;

const ROOT_USAGE = (prog: string) => `usage: ${prog} [-h] {enqueue,drain,status,clear}\n`;
const ROOT_HELP = (prog: string) =>
  `${ROOT_USAGE(prog)}
Queue and pace automatic resumes for T3 Code threads that ended on usage limits,
transient API/network errors, outdated client versions, or OAuth expiry.

subcommands:
  enqueue   Append a failed turn (StopFailure hook stdin or flags) to the queue
  drain     Scan T3 failures and resume ready threads with pacing and backoff
  status    Inspect the current queue and pending auth handoffs
  clear     Remove queued entries and pending auth files
`;

const ENQUEUE_USAGE = (prog: string) =>
  `usage: ${prog} [-h] [--thread ID] [--provider NAME] [--error TYPE] [--details TEXT] [--message TEXT] [--reset-at TIME] [--session ID] [--run-id ID] [--max-attempts N] [--t3-home DIR] [--state DIR] [--no-stdin] [--json]\n`;

const ENQUEUE_HELP = (prog: string, host: Host) =>
  `${ENQUEUE_USAGE(prog)}
Record a failed agent turn (Claude Code StopFailure hook JSON on stdin, or flags)
in the local resume queue. Non-T3 sessions (such as desktop-app sessions) are logged
as unresumable without failing the hook.

options:
  -h, --help         show this help message and exit
  --thread ID        T3 thread id (defaults to $T3CODE_THREAD_ID or SQLite lookup by --session)
  --provider NAME    provider name: claude, codex, antigravity (default claude)
  --error TYPE       error type (default from stdin StopFailure JSON, else unknown)
  --details TEXT     error details used for classification and reset parsing
  --message TEXT     last assistant message (used only for reset parsing, never classification)
  --reset-at TIME    explicit reset time (ISO 8601 with Z or offset, epoch seconds, or duration like 2m)
  --session ID       native provider session id for SQLite thread lookup
  --run-id ID        T3 run id for deduplication
  --max-attempts N   maximum retry attempts (default ${numberText(DEFAULT_MAX_ATTEMPTS)})
  --t3-home DIR      T3 Code data directory (default $T3CODE_HOME or ~/.t3)
  --state DIR        state directory (default ${defaultStateDirectory(host.env)})
  --no-stdin         do not read StopFailure JSON from stdin
  --json             print JSON output
`;

const DRAIN_USAGE = (prog: string) =>
  `usage: ${prog} [-h] [--state DIR] [--t3-home DIR] [--t3-cli PATH] [--max-per-drain N] [--stagger SECONDS] [--max-attempts N] [--auth-notify CMD] [--no-scan-t3] [--scan-since TIME] [--skip-pace-check] [--dry-run] [--watch] [--interval SECONDS] [--json]\n`;

const DRAIN_HELP = (prog: string, host: Host) =>
  `${DRAIN_USAGE(prog)}
Drain the local resume queue after resets and backoffs pass, paced across threads.
Also scans T3 Code's read-only SQLite state for newly failed runs across Claude,
Codex, and Antigravity threads.

options:
  -h, --help          show this help message and exit
  --state DIR         state directory (default ${defaultStateDirectory(host.env)})
  --t3-home DIR       T3 Code data directory (default $T3CODE_HOME or ~/.t3)
  --t3-cli PATH       t3 executable (default $T3CODE_CLI_PATH, PATH, or ~/.t3/bin/t3)
  --max-per-drain N   global cap on resumes sent per drain (default ${numberText(DEFAULT_MAX_PER_DRAIN)})
  --stagger SECONDS   minimum global delay between resume sends (default ${numberText(DEFAULT_STAGGER_S)})
  --max-attempts N    maximum retry attempts per entry (default ${numberText(DEFAULT_MAX_ATTEMPTS)})
  --auth-notify CMD   command run with the 0600 pending-auth file path on OAuth expiry
  --no-scan-t3        skip scanning T3 SQLite for failed runs
  --scan-since TIME   lookback duration (2h, 30m), ISO timestamp/date, or unix epoch
  --skip-pace-check   skip live agent-pace window/pool reads
  --dry-run           evaluate and preview without mutating queue or sending prompts
  --watch             keep draining every --interval seconds
  --interval SECONDS  poll interval for --watch (default ${numberText(DEFAULT_INTERVAL_S)})
  --json              print JSON output
`;

const STATUS_USAGE = (prog: string) => `usage: ${prog} [-h] [--state DIR] [--json]\n`;
const STATUS_HELP = (prog: string, host: Host) =>
  `${STATUS_USAGE(prog)}
Show queued threads, pending OAuth expiries (without printing sign-in URLs),
and resume state.

options:
  -h, --help   show this help message and exit
  --state DIR  state directory (default ${defaultStateDirectory(host.env)})
  --json       print JSON output
`;

const CLEAR_USAGE = (prog: string) => `usage: ${prog} [-h] [--thread ID] [--all] [--state DIR] [--json]\n`;
const CLEAR_HELP = (prog: string, host: Host) =>
  `${CLEAR_USAGE(prog)}
Remove one thread or all entries from the resume queue and clean up pending auth state.

options:
  -h, --help   show this help message and exit
  --thread ID  remove this thread id from the queue
  --all        clear the entire queue and all pending auth files
  --state DIR  state directory (default ${defaultStateDirectory(host.env)})
  --json       print JSON output
`;

function usageFail(prog: string, usage: string, message: string, host: Host): number {
  host.stderr(`${usage}${prog}: error: ${message}\n`);
  return 2;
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

const CATEGORY_RANK: Readonly<Record<ResumeCategory, number>> = {
  oauth_expired: 5,
  client_version: 4,
  rate_limit: 3,
  network: 2,
  max_output_tokens: 1,
  non_retryable: 0,
};

function upsertEntry(
  queue: ResumeEntry[],
  candidate: ResumeEntry,
  state: ResumeState,
): { action: "enqueued" | "updated" | "exhausted"; entry: ResumeEntry | null } {
  const existingIdx = queue.findIndex((e) => e.threadId === candidate.threadId);
  if (existingIdx >= 0) {
    const existing = queue[existingIdx] as ResumeEntry;
    const keepExistingCat = CATEGORY_RANK[existing.category] > CATEGORY_RANK[candidate.category];
    const category = keepExistingCat ? existing.category : candidate.category;
    const resetAt = candidate.resetAt ?? existing.resetAt;
    const resetKind = candidate.resetAt !== null ? candidate.resetKind : existing.resetKind;
    const status =
      existing.status === "awaiting_auth" || category === "oauth_expired" ? "awaiting_auth" : "queued";
    const updated: ResumeEntry = {
      ...existing,
      error: keepExistingCat ? existing.error : candidate.error,
      category,
      details: candidate.details ?? existing.details,
      resetAt,
      resetKind,
      readyAt: Math.max(existing.readyAt, candidate.readyAt, resetAt !== null ? resetAt + RESET_BUFFER_S : 0),
      failedAt: Math.max(existing.failedAt, candidate.failedAt),
      status,
      runId: candidate.runId ?? existing.runId,
    };
    queue[existingIdx] = updated;
    return { action: "updated", entry: updated };
  }

  const prior = state.threadBackoff[candidate.threadId];
  const usesBackoff =
    candidate.category === "network" ||
    candidate.category === "client_version" ||
    candidate.category === "max_output_tokens" ||
    candidate.category === "oauth_expired" ||
    (candidate.category === "rate_limit" && candidate.resetAt === null);
  if (prior && candidate.failedAt - prior.updatedAt <= THREAD_BACKOFF_TTL_S && usesBackoff) {
    if (prior.attempts >= candidate.maxAttempts) {
      return { action: "exhausted", entry: null };
    }
    const base =
      candidate.category === "rate_limit" ? 60 : candidate.category === "max_output_tokens" ? 15 : 30;
    candidate.attempts = prior.attempts;
    candidate.readyAt = Math.max(
      candidate.readyAt,
      candidate.failedAt + backoffSeconds(prior.attempts + 1, base),
    );
  }
  queue.push(candidate);
  return { action: "enqueued", entry: candidate };
}

async function recordFailedAttempt(
  stateDir: string,
  entryId: string,
  threadId: string,
  provider: string,
  reason: string,
  baseBackoffS: number,
  now: number,
  options: { readonly recordUpdateCooldown?: boolean } = {},
): Promise<{ readonly outcome: "exhausted" | "deferred"; readonly readyAt: number }> {
  return withResumeLock(stateDir, () => {
    const q = readQueue(stateDir);
    const st = readState(stateDir);
    if (options.recordUpdateCooldown) {
      st.lastUpdateAt = now;
      st.lastUpdateOk = false;
    }
    const idx = q.findIndex((e) => e.id === entryId);
    if (idx < 0) {
      writeState(stateDir, st, now);
      return { outcome: "deferred" as const, readyAt: now + baseBackoffS };
    }
    const target = q[idx] as ResumeEntry;
    target.sendingAt = null;
    target.attempts += 1;
    if (target.attempts >= target.maxAttempts) {
      q.splice(idx, 1);
      writeQueue(stateDir, q);
      writeState(stateDir, st, now);
      appendHistory(stateDir, {
        time: isoUtc(now),
        action: "exhausted",
        threadId,
        provider,
        reason,
      });
      return { outcome: "exhausted" as const, readyAt: now };
    }
    target.readyAt = now + backoffSeconds(target.attempts, baseBackoffS);
    writeQueue(stateDir, q);
    writeState(stateDir, st, now);
    return { outcome: "deferred" as const, readyAt: target.readyAt };
  });
}

const ENQUEUE_DEFS: readonly OptionDef[] = [
  { flag: "--thread", kind: "value" },
  { flag: "--provider", kind: "value" },
  { flag: "--error", kind: "value" },
  { flag: "--details", kind: "value" },
  { flag: "--message", kind: "value" },
  { flag: "--reset-at", kind: "value" },
  { flag: "--session", kind: "value" },
  { flag: "--run-id", kind: "value" },
  { flag: "--max-attempts", kind: "value" },
  { flag: "--t3-home", kind: "value" },
  { flag: "--state", kind: "value" },
  { flag: "--no-stdin", kind: "bool" },
  { flag: "--json", kind: "bool" },
];

async function runEnqueue(argv: readonly string[], prog: string, host: Host): Promise<number> {
  const parsed = parseFlags(argv, ENQUEUE_DEFS);
  if (parsed.kind === "help") {
    host.stdout(ENQUEUE_HELP(prog, host));
    return 0;
  }
  if (parsed.kind === "error") {
    return usageFail(prog, ENQUEUE_USAGE(prog), parsed.message, host);
  }
  const f = parsed.flags;
  const stateDir = strFlag(f, "--state") ?? defaultStateDirectory(host.env);
  const maxAttemptsRaw = strFlag(f, "--max-attempts");
  const maxAttempts = maxAttemptsRaw === null ? DEFAULT_MAX_ATTEMPTS : parseIntText(maxAttemptsRaw);
  if (maxAttempts === null || maxAttempts <= 0) {
    return usageFail(
      prog,
      ENQUEUE_USAGE(prog),
      `argument --max-attempts: invalid positive integer: ${stringRepr(maxAttemptsRaw ?? "")}`,
      host,
    );
  }

  const now = host.now();
  const resetAtRaw = strFlag(f, "--reset-at");
  const explicitReset =
    resetAtRaw !== null ? parseResetTime(resetAtRaw, now, host.timeZone, { allowBareEpoch: true }) : null;
  if (resetAtRaw !== null && explicitReset === null) {
    return usageFail(
      prog,
      ENQUEUE_USAGE(prog),
      `argument --reset-at: invalid reset time: ${stringRepr(resetAtRaw)}`,
      host,
    );
  }

  const stdinData = readHookStdin(host, boolFlag(f, "--no-stdin"));
  const t3Home = t3HomeDirectory(host.env, strFlag(f, "--t3-home"));
  const sessionId =
    strFlag(f, "--session") ?? (typeof stdinData.session_id === "string" ? stdinData.session_id : null);
  const errorName =
    strFlag(f, "--error") ?? (typeof stdinData.error === "string" ? stdinData.error : "unknown");
  const details =
    strFlag(f, "--details") ?? (typeof stdinData.error_details === "string" ? stdinData.error_details : null);
  const lastMessage =
    strFlag(f, "--message") ??
    (typeof stdinData.last_assistant_message === "string" ? stdinData.last_assistant_message : null);
  const provider = normalizeProvider(strFlag(f, "--provider") ?? "claude");

  const threadFlag = strFlag(f, "--thread");
  if (threadFlag !== null && threadFlag.trim().length === 0) {
    return usageFail(prog, ENQUEUE_USAGE(prog), "argument --thread: must not be empty", host);
  }
  let threadId = threadFlag?.trim() || host.env.T3CODE_THREAD_ID?.trim() || null;
  if (threadId === null && sessionId !== null) {
    threadId = lookupThreadBySessionId(t3Home, sessionId);
  }

  // Classify strictly from structured error + details (never assistant prose).
  const category = classifyFailure({ error: errorName, details });
  const parsedReset =
    explicitReset ??
    parseResetTime(details, now, host.timeZone) ??
    parseResetTime(lastMessage, now, host.timeZone);

  const outcome = await withResumeLock(stateDir, () => {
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
      return { action: "unresumable" as const, reason: "no_t3_thread_desktop_or_cli_gap", entry: null };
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
      return { action: "skipped" as const, reason: "non_retryable", entry: null };
    }
    const queue = readQueue(stateDir);
    const state = readState(stateDir);
    const candidate = newEntry({
      threadId,
      provider,
      error: errorName,
      category,
      details,
      resetAt: parsedReset?.resetAt ?? null,
      resetKind: parsedReset?.kind ?? null,
      failedAt: now,
      enqueuedAt: now,
      maxAttempts,
      runId: strFlag(f, "--run-id"),
      sessionId,
    });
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

  if (boolFlag(f, "--json")) {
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
  // Phase 1 (brief lock): scan local read-only T3 SQLite and snapshot queue + state.
  let snapshotQueue: ResumeEntry[] = [];
  let snapshotState: ResumeState = emptyState();
  let scanned = 0;

  await withResumeLock(opts.stateDir, () => {
    const now = host.now();
    snapshotQueue = readQueue(opts.stateDir);
    snapshotState = readState(opts.stateDir);

    if (opts.scanT3) {
      if (snapshotState.lastScanAt === null && opts.scanSince === null) {
        snapshotState.lastScanAt = now;
      } else {
        const since = opts.scanSince ?? snapshotState.lastScanAt ?? now;
        const failures = scanFailedT3Runs(opts.t3Home, since, host);
        const t3AutoResumeEnabled = readT3AutoResumeEnabled(opts.t3Home);
        let maxCompleted = since;
        let heldForT3Arm: number | null = null;
        for (const f of failures) {
          if (snapshotState.handledRuns[f.runId] !== undefined) {
            if (f.completedAt > maxCompleted) {
              maxCompleted = f.completedAt;
            }
            continue;
          }
          if (f.settled) {
            snapshotState.handledRuns[f.runId] = now;
            if (f.completedAt > maxCompleted) {
              maxCompleted = f.completedAt;
            }
            continue;
          }
          if (f.limitRecoveryArmed) {
            // T3 Code's built-in UsageLimitRecoveryWorker already owns this run.
            snapshotState.handledRuns[f.runId] = now;
            if (!opts.dryRun) {
              appendHistory(opts.stateDir, {
                time: isoUtc(now),
                action: "skipped",
                reason: "t3_limit_recovery_armed",
                threadId: f.threadId,
                runId: f.runId,
                provider: f.provider,
              });
            }
            if (f.completedAt > maxCompleted) {
              maxCompleted = f.completedAt;
            }
            continue;
          }
          if (
            t3AutoResumeEnabled &&
            f.failureClass === "usage_limit" &&
            f.resetAt !== null &&
            f.resetAt > f.completedAt &&
            now < f.completedAt + T3_ARM_GRACE_S
          ) {
            // Give T3 Code's 5-second UsageLimitRecoveryWorker loop time to arm limitRecovery first.
            heldForT3Arm = heldForT3Arm === null ? f.completedAt : Math.min(heldForT3Arm, f.completedAt);
            continue;
          }
          if (f.completedAt > maxCompleted) {
            maxCompleted = f.completedAt;
          }
          const category = classifyFailure({
            error: f.failureClass,
            code: f.code,
            details: f.message,
            failureClass: f.failureClass,
          });
          if (category === "non_retryable") {
            snapshotState.handledRuns[f.runId] = now;
            continue;
          }
          const parsedReset =
            f.resetAt !== null
              ? { resetAt: f.resetAt, kind: "iso" as const }
              : parseResetTime(f.message, f.completedAt, host.timeZone);
          const candidate = newEntry({
            threadId: f.threadId,
            provider: f.provider,
            error: f.code ?? f.failureClass ?? "failed",
            category,
            details: f.message,
            resetAt: parsedReset?.resetAt ?? null,
            resetKind: parsedReset?.kind ?? null,
            failedAt: f.completedAt,
            enqueuedAt: now,
            maxAttempts: opts.maxAttempts,
            runId: f.runId,
            sessionId: null,
          });
          const res = upsertEntry(snapshotQueue, candidate, snapshotState);
          if (res.action === "exhausted") {
            snapshotState.handledRuns[f.runId] = now;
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
        const advanced = Math.max(snapshotState.lastScanAt ?? 0, maxCompleted);
        snapshotState.lastScanAt = heldForT3Arm !== null ? Math.min(advanced, heldForT3Arm - 1) : advanced;
      }
      if (!opts.dryRun) {
        writeQueue(opts.stateDir, snapshotQueue);
        writeState(opts.stateDir, snapshotState, now);
      }
    }
  });

  // Phase 2 (unlocked): read provider pacing / credential state once per provider present.
  const providersNeeded = new Set(snapshotQueue.map((e) => e.provider));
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

  // Phase 3a (unlocked): fast local SQLite inspection to prune archived / user-posted entries
  // without holding .resume.lock and without spawning `t3 thread show` for far-future entries.
  const sqliteSkips = new Map<string, string>();
  for (const entry of snapshotQueue) {
    const dbCheck = inspectViaSqlite(opts.t3Home, entry.threadId, entry.failedAt, entry.runId);
    if (dbCheck !== null && dbCheck.action === "skip") {
      sqliteSkips.set(entry.id, dbCheck.reason);
    }
  }

  // Phase 3b (brief lock): apply SQLite skips, handle OAuth promotion/recording, and prepare
  // pending-auth notifications to fire outside the lock.
  const notificationsToRun: { provider: string; filePath: string; threadCount: number }[] = [];
  let candidates: ResumeEntry[] = [];

  const applyPhase3 = () => {
    const now = host.now();
    // In dry-run, keep the in-memory queue (including scanned entries) instead of re-reading disk.
    const queue = opts.dryRun ? snapshotQueue.map((e) => ({ ...e })) : readQueue(opts.stateDir);
    const state = opts.dryRun ? snapshotState : readState(opts.stateDir);

    // Track providers that failed auth on this drain.
    for (const [provider, pace] of paceByProvider) {
      if (pace.authFailed) {
        const existing = readPendingAuth(opts.stateDir, provider);
        if (existing && !existing.authFailedObserved && !opts.dryRun) {
          existing.authFailedObserved = true;
          writePendingAuth(opts.stateDir, existing);
        }
      }
    }

    // Promote awaiting_auth entries when credentials recover (or fallback timer when probe has no observation).
    const confirmedAuthRecovered = new Set<string>();
    for (const e of queue) {
      if (e.status !== "awaiting_auth") {
        continue;
      }
      const pace = paceByProvider.get(e.provider);
      if (pace?.authFailed) {
        continue;
      }
      const pending = readPendingAuth(opts.stateDir, e.provider);
      if (pace?.hasCredentialProbe && pace.observedAt !== null) {
        const freshAfterFail = pace.observedAt > e.failedAt + 5;
        const observedRecovery = pending?.authFailedObserved === true;
        const confirmedRecovery = observedRecovery || now - e.failedAt >= AUTH_UNOBSERVED_WAIT_S;
        if (freshAfterFail && confirmedRecovery) {
          e.status = "queued";
          e.readyAt = now;
          if (observedRecovery) {
            confirmedAuthRecovered.add(e.provider);
          }
        }
      } else if (now - e.failedAt >= AUTH_RETRY_FALLBACK_S) {
        e.status = "queued";
        e.readyAt = now;
      }
    }
    for (const provider of confirmedAuthRecovered) {
      delete state.lastAuthNotifiedAt[provider];
    }

    const authBuckets = new Map<
      string,
      { threads: string[]; signInUrl: string | null; authFailed: boolean }
    >();
    const kept: ResumeEntry[] = [];
    const nextCandidates: ResumeEntry[] = [];

    for (const entry of queue) {
      const skipReason = sqliteSkips.get(entry.id);
      if (skipReason !== undefined) {
        skipped.push({ threadId: entry.threadId, reason: skipReason });
        if (entry.runId) {
          state.handledRuns[entry.runId] = now;
        }
        if (!opts.dryRun) {
          appendHistory(opts.stateDir, {
            time: isoUtc(now),
            action: "skipped",
            reason: skipReason,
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
        const bucket = authBuckets.get(entry.provider) ?? {
          threads: [],
          signInUrl: null,
          authFailed: pace?.authFailed === true,
        };
        bucket.threads.push(entry.threadId);
        const foundUrl = extractSignInUrl(entry.details) ?? pace?.signInUrl ?? null;
        if (foundUrl !== null && bucket.signInUrl === null) {
          bucket.signInUrl = foundUrl;
        }
        authBuckets.set(entry.provider, bucket);
        kept.push(entry);
        deferred.push({
          threadId: entry.threadId,
          reason: "awaiting_oauth_signin",
          readyAt: isoUtc(now),
        });
        continue;
      }

      kept.push(entry);
      nextCandidates.push(entry);
    }

    // Write/update pending-auth files for active auth expiries and clear stale ones.
    for (const [provider, bucket] of authBuckets) {
      const existing = readPendingAuth(opts.stateDir, provider);
      const mergedThreads = [...new Set([...(existing?.threadIds ?? []), ...bucket.threads])];
      const prevNotified = state.lastAuthNotifiedAt[provider];
      const recentlyNotified = prevNotified !== undefined && now - prevNotified < AUTH_NOTIFY_COOLDOWN_S;
      const record: PendingAuthRecord = {
        provider,
        threadIds: mergedThreads,
        signInUrl: bucket.signInUrl ?? existing?.signInUrl ?? null,
        detectedAt: existing?.detectedAt ?? now,
        notifiedAt: existing?.notifiedAt ?? (recentlyNotified ? prevNotified : null),
        authFailedObserved: (existing?.authFailedObserved ?? false) || bucket.authFailed,
      };
      if (!opts.dryRun) {
        const filePath = writePendingAuth(opts.stateDir, record);
        if (record.notifiedAt === null && opts.authNotify !== null) {
          notificationsToRun.push({ provider, filePath, threadCount: mergedThreads.length });
        }
      }
    }

    if (!opts.dryRun) {
      for (const existingAuth of listPendingAuth(opts.stateDir)) {
        const stillAwaiting = authBuckets.has(existingAuth.provider);
        const pace = paceByProvider.get(existingAuth.provider);
        if (!stillAwaiting && !pace?.authFailed) {
          clearPendingAuth(opts.stateDir, existingAuth.provider);
        }
      }
      writeQueue(opts.stateDir, kept);
      writeState(opts.stateDir, state, now);
    }
    candidates = nextCandidates;
    snapshotState = state;
  };

  if (opts.dryRun) {
    applyPhase3();
  } else {
    await withResumeLock(opts.stateDir, applyPhase3);
  }

  // Run --auth-notify commands outside .resume.lock so enqueue hooks never block on them.
  for (const n of notificationsToRun) {
    const notifyRes = runAuthNotify(opts.authNotify as string, n.filePath, host);
    if (notifyRes.ok) {
      const nowNotified = host.now();
      await withResumeLock(opts.stateDir, () => {
        const rec = readPendingAuth(opts.stateDir, n.provider);
        if (rec !== null) {
          rec.notifiedAt = nowNotified;
          writePendingAuth(opts.stateDir, rec);
        }
        const st = readState(opts.stateDir);
        st.lastAuthNotifiedAt[n.provider] = nowNotified;
        writeState(opts.stateDir, st, nowNotified);
      });
      authNotified.push(n.provider);
      appendHistory(opts.stateDir, {
        time: isoUtc(nowNotified),
        action: "auth_notified",
        provider: n.provider,
        threadCount: n.threadCount,
      });
    } else {
      host.stderr(
        `agent-pace resume: auth-notify failed for ${n.provider}: ${notifyRes.detail ?? "error"}\n`,
      );
    }
  }

  // Phase 4: Sort ready candidates FIFO and send with global + per-provider pacing and claim locks.
  candidates.sort((a, b) => a.readyAt - b.readyAt || a.failedAt - b.failedAt);
  let totalSent = 0;
  const sentCountByProvider = new Map<string, number>();

  for (const candidate of candidates) {
    const pace = paceByProvider.get(candidate.provider) ?? openPace(opts.maxPerDrain);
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

    const providerSent = sentCountByProvider.get(candidate.provider) ?? 0;
    if (totalSent >= opts.maxPerDrain || providerSent >= pace.allowedBatch) {
      deferred.push({
        threadId: candidate.threadId,
        reason: pace.allowedBatch === 0 ? "no_lane_headroom" : "paced_batch_limit",
        readyAt: isoUtc(nowBefore + Math.max(opts.staggerS, 30)),
      });
      continue;
    }

    // Global stagger across earlier drains and earlier items in this drain.
    const lastSentGlobal = snapshotState.lastSentAtGlobal;
    if (opts.staggerS > 0 && lastSentGlobal !== null && nowBefore - lastSentGlobal < opts.staggerS) {
      const waitS = opts.staggerS - (nowBefore - lastSentGlobal);
      if (totalSent > 0 && !opts.dryRun) {
        await host.sleep(waitS);
      } else {
        deferred.push({
          threadId: candidate.threadId,
          reason: "paced_stagger",
          readyAt: isoUtc(lastSentGlobal + opts.staggerS),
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
      totalSent += 1;
      sentCountByProvider.set(candidate.provider, providerSent + 1);
      snapshotState.lastSentAtGlobal = host.now();
      snapshotState.lastSentAt[candidate.provider] = snapshotState.lastSentAtGlobal;
      continue;
    }

    if (opts.t3Cli === null) {
      deferred.push({
        threadId: candidate.threadId,
        reason: "t3_cli_not_found",
        readyAt: isoUtc(host.now() + 60),
      });
      continue;
    }

    // Claim entry under brief lock before inspecting/updating/sending so concurrent drains never double-send.
    const claim = await withResumeLock(opts.stateDir, () => {
      const nowClaim = host.now();
      const q = readQueue(opts.stateDir);
      const target = q.find((e) => e.id === candidate.id);
      if (!target) {
        return null;
      }
      if (target.sendingAt !== null && nowClaim - target.sendingAt < CLAIM_TTL_S) {
        return null;
      }
      target.sendingAt = nowClaim;
      writeQueue(opts.stateDir, q);
      return { claimTime: nowClaim, claimedFailedAt: target.failedAt };
    });
    if (claim === null) {
      deferred.push({
        threadId: candidate.threadId,
        reason: "already_claimed",
        readyAt: isoUtc(host.now() + 30),
      });
      continue;
    }

    // Live inspection (unlocked) right before `claude update` / `t3 thread send`.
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
      await withResumeLock(opts.stateDir, () => {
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

    // Client-version error: run `claude update` only after confirming the thread will be resumed.
    // Never send a resume while a failed update is still in its cooldown window.
    let activeClaimTime = claim.claimTime;
    if (candidate.category === "client_version" && candidate.provider === "claude") {
      const nowForUpdate = host.now();
      const inCooldown =
        snapshotState.lastUpdateAt !== null && nowForUpdate - snapshotState.lastUpdateAt < UPDATE_COOLDOWN_S;
      if (inCooldown && !snapshotState.lastUpdateOk) {
        const cooldownEnd = (snapshotState.lastUpdateAt as number) + UPDATE_COOLDOWN_S;
        await withResumeLock(opts.stateDir, () => {
          const q = readQueue(opts.stateDir);
          const target = q.find((e) => e.id === candidate.id);
          if (target) {
            target.sendingAt = null;
            target.readyAt = Math.max(target.readyAt, cooldownEnd);
            writeQueue(opts.stateDir, q);
          }
        });
        deferred.push({
          threadId: candidate.threadId,
          reason: "claude_update_cooldown",
          readyAt: isoUtc(cooldownEnd),
        });
        continue;
      }
      if (!inCooldown) {
        const updateRes = runClaudeUpdate(host);
        snapshotState.lastUpdateAt = nowForUpdate;
        snapshotState.lastUpdateOk = updateRes.ok;
        if (!updateRes.ok) {
          const safeDetail = redactUrls(updateRes.detail) ?? "claude update failed";
          const failRes = await recordFailedAttempt(
            opts.stateDir,
            candidate.id,
            candidate.threadId,
            candidate.provider,
            safeDetail,
            60,
            nowForUpdate,
            { recordUpdateCooldown: true },
          );
          if (failRes.outcome === "exhausted") {
            exhausted.push({ threadId: candidate.threadId, reason: safeDetail });
          } else {
            deferred.push({
              threadId: candidate.threadId,
              reason: "claude_update_failed",
              readyAt: isoUtc(failRes.readyAt),
            });
          }
          continue;
        }
        updatedClaude = true;
        // Persist successful update cooldown and renew claim timestamp before sending.
        const nowRenew = host.now();
        await withResumeLock(opts.stateDir, () => {
          const q = readQueue(opts.stateDir);
          const target = q.find((e) => e.id === candidate.id);
          if (target) {
            target.sendingAt = nowRenew;
            writeQueue(opts.stateDir, q);
          }
          const st = readState(opts.stateDir);
          st.lastUpdateAt = nowForUpdate;
          st.lastUpdateOk = true;
          writeState(opts.stateDir, st, nowRenew);
        });
        activeClaimTime = nowRenew;
        appendHistory(opts.stateDir, {
          time: isoUtc(nowForUpdate),
          action: "update_ran",
          provider: "claude",
          threadId: candidate.threadId,
        });
      }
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
    if (sendRes.ok) {
      await withResumeLock(opts.stateDir, () => {
        const q = readQueue(opts.stateDir);
        const idx = q.findIndex((e) => e.id === candidate.id);
        if (idx >= 0) {
          const current = q[idx] as ResumeEntry;
          // Remove only if no newer StopFailure merged into this entry while the lock was released.
          if (current.failedAt === claim.claimedFailedAt && current.sendingAt === activeClaimTime) {
            q.splice(idx, 1);
          } else {
            current.sendingAt = null;
          }
        }
        const st = readState(opts.stateDir);
        st.lastUpdateAt = snapshotState.lastUpdateAt;
        st.lastUpdateOk = snapshotState.lastUpdateOk;
        st.lastSentAtGlobal = nowAfter;
        st.lastSentAt[candidate.provider] = nowAfter;
        if (candidate.runId) {
          st.handledRuns[candidate.runId] = nowAfter;
        }
        st.threadBackoff[candidate.threadId] = {
          attempts: candidate.attempts + 1,
          updatedAt: nowAfter,
        };
        writeQueue(opts.stateDir, q);
        writeState(opts.stateDir, st, nowAfter);
      });
      snapshotState.lastSentAtGlobal = nowAfter;
      snapshotState.lastSentAt[candidate.provider] = nowAfter;
      sent.push({
        threadId: candidate.threadId,
        provider: candidate.provider,
        category: candidate.category,
      });
      totalSent += 1;
      sentCountByProvider.set(candidate.provider, providerSent + 1);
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
    } else {
      const safeDetail = redactUrls(sendRes.detail) ?? "t3 thread send failed";
      const failRes = await recordFailedAttempt(
        opts.stateDir,
        candidate.id,
        candidate.threadId,
        candidate.provider,
        safeDetail,
        30,
        nowAfter,
      );
      if (failRes.outcome === "exhausted") {
        exhausted.push({ threadId: candidate.threadId, reason: safeDetail });
      } else {
        deferred.push({
          threadId: candidate.threadId,
          reason: "send_failed_backoff",
          readyAt: isoUtc(failRes.readyAt),
        });
      }
    }
  }

  const remaining = opts.dryRun
    ? Math.max(0, candidates.length - sent.length)
    : readQueue(opts.stateDir).length;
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

const DRAIN_DEFS: readonly OptionDef[] = [
  { flag: "--state", kind: "value" },
  { flag: "--t3-home", kind: "value" },
  { flag: "--t3-cli", kind: "value" },
  { flag: "--max-per-drain", kind: "value" },
  { flag: "--stagger", kind: "value" },
  { flag: "--max-attempts", kind: "value" },
  { flag: "--auth-notify", kind: "value" },
  { flag: "--scan-since", kind: "value" },
  { flag: "--interval", kind: "value" },
  { flag: "--no-scan-t3", kind: "bool" },
  { flag: "--skip-pace-check", kind: "bool" },
  { flag: "--dry-run", kind: "bool" },
  { flag: "--watch", kind: "bool" },
  { flag: "--json", kind: "bool" },
];

async function runDrain(argv: readonly string[], prog: string, host: Host): Promise<number> {
  const parsed = parseFlags(argv, DRAIN_DEFS);
  if (parsed.kind === "help") {
    host.stdout(DRAIN_HELP(prog, host));
    return 0;
  }
  if (parsed.kind === "error") {
    return usageFail(prog, DRAIN_USAGE(prog), parsed.message, host);
  }
  const f = parsed.flags;
  const usage = DRAIN_USAGE(prog);

  const stateDir = strFlag(f, "--state") ?? defaultStateDirectory(host.env);
  const maxPerDrainRaw = strFlag(f, "--max-per-drain");
  const maxPerDrain = maxPerDrainRaw === null ? DEFAULT_MAX_PER_DRAIN : parseIntText(maxPerDrainRaw);
  if (maxPerDrain === null || maxPerDrain <= 0) {
    return usageFail(
      prog,
      usage,
      `argument --max-per-drain: invalid positive integer: ${stringRepr(maxPerDrainRaw ?? "")}`,
      host,
    );
  }

  const staggerRaw = strFlag(f, "--stagger");
  const staggerS = staggerRaw === null ? DEFAULT_STAGGER_S : parseFloatText(staggerRaw);
  if (staggerS === null || !Number.isFinite(staggerS) || staggerS < 0) {
    return usageFail(
      prog,
      usage,
      `argument --stagger: invalid non-negative number: ${stringRepr(staggerRaw ?? "")}`,
      host,
    );
  }

  const maxAttemptsRaw = strFlag(f, "--max-attempts");
  const maxAttempts = maxAttemptsRaw === null ? DEFAULT_MAX_ATTEMPTS : parseIntText(maxAttemptsRaw);
  if (maxAttempts === null || maxAttempts <= 0) {
    return usageFail(
      prog,
      usage,
      `argument --max-attempts: invalid positive integer: ${stringRepr(maxAttemptsRaw ?? "")}`,
      host,
    );
  }

  const intervalRaw = strFlag(f, "--interval");
  const intervalS = intervalRaw === null ? DEFAULT_INTERVAL_S : parseIntText(intervalRaw);
  if (intervalS === null || intervalS <= 0) {
    return usageFail(
      prog,
      usage,
      `argument --interval: invalid positive integer: ${stringRepr(intervalRaw ?? "")}`,
      host,
    );
  }

  const scanSinceRaw = strFlag(f, "--scan-since");
  let scanSince: number | null = null;
  if (scanSinceRaw !== null) {
    scanSince = parseSinceTime(scanSinceRaw, host.now(), host.timeZone);
    if (scanSince === null) {
      return usageFail(
        prog,
        usage,
        `argument --scan-since: invalid timestamp or duration: ${stringRepr(scanSinceRaw)}`,
        host,
      );
    }
  }

  const authNotifyFlag = strFlag(f, "--auth-notify");
  if (authNotifyFlag !== null && authNotifyFlag.trim().length === 0) {
    return usageFail(prog, usage, "argument --auth-notify: must not be empty", host);
  }
  const t3CliFlag = strFlag(f, "--t3-cli");
  const t3Cli = resolveT3Cli(host, t3CliFlag);
  if (t3CliFlag !== null && t3Cli === null) {
    return usageFail(prog, usage, `argument --t3-cli: executable not found: ${stringRepr(t3CliFlag)}`, host);
  }
  const t3HomeFlag = strFlag(f, "--t3-home");
  const t3Home = t3HomeDirectory(host.env, t3HomeFlag);
  const explicitT3Home = Boolean(t3HomeFlag?.trim() || host.env.T3CODE_HOME?.trim());
  const watch = boolFlag(f, "--watch");
  const jsonOut = boolFlag(f, "--json");

  for (;;) {
    try {
      const report = await drainOnce(
        {
          stateDir,
          t3Home,
          explicitT3Home,
          t3Cli,
          maxPerDrain,
          staggerS,
          maxAttempts,
          authNotify: strFlag(f, "--auth-notify"),
          scanT3: !boolFlag(f, "--no-scan-t3"),
          scanSince,
          skipPaceCheck: boolFlag(f, "--skip-pace-check"),
          dryRun: boolFlag(f, "--dry-run"),
        },
        host,
      );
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
    } catch (error) {
      const text = survivableErrorText(error);
      if (text === null || !watch) {
        throw error;
      }
      host.stderr(`agent-pace resume: ${text}\n`);
    }
    if (!watch) {
      return 0;
    }
    await host.sleep(intervalS);
  }
}

const STATUS_DEFS: readonly OptionDef[] = [
  { flag: "--state", kind: "value" },
  { flag: "--json", kind: "bool" },
];

async function runStatus(argv: readonly string[], prog: string, host: Host): Promise<number> {
  const parsed = parseFlags(argv, STATUS_DEFS);
  if (parsed.kind === "help") {
    host.stdout(STATUS_HELP(prog, host));
    return 0;
  }
  if (parsed.kind === "error") {
    return usageFail(prog, STATUS_USAGE(prog), parsed.message, host);
  }
  const stateDir = strFlag(parsed.flags, "--state") ?? defaultStateDirectory(host.env);
  const queue = readQueue(stateDir);
  const state = readState(stateDir);
  const pendingAuth = listPendingAuth(stateDir).map((p) => ({
    provider: p.provider,
    threadIds: p.threadIds,
    hasSignInUrl: p.signInUrl !== null,
    detectedAt: isoUtc(p.detectedAt),
    notifiedAt: isoOrNull(p.notifiedAt),
  }));

  if (boolFlag(parsed.flags, "--json")) {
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
      `  ${e.provider} ${e.threadId} [${e.category}] status=${e.status} ready=${isoUtc(e.readyAt)} attempts=${numberText(e.attempts)}/${numberText(e.maxAttempts)}\n`,
    );
  }
  for (const p of pendingAuth) {
    host.stdout(
      `  auth pending: ${p.provider} (${numberText(p.threadIds.length)} thread(s), notified=${p.notifiedAt ?? "no"})\n`,
    );
  }
  return 0;
}

const CLEAR_DEFS: readonly OptionDef[] = [
  { flag: "--thread", kind: "value" },
  { flag: "--all", kind: "bool" },
  { flag: "--state", kind: "value" },
  { flag: "--json", kind: "bool" },
];

async function runClear(argv: readonly string[], prog: string, host: Host): Promise<number> {
  const parsed = parseFlags(argv, CLEAR_DEFS);
  if (parsed.kind === "help") {
    host.stdout(CLEAR_HELP(prog, host));
    return 0;
  }
  if (parsed.kind === "error") {
    return usageFail(prog, CLEAR_USAGE(prog), parsed.message, host);
  }
  const f = parsed.flags;
  const stateDir = strFlag(f, "--state") ?? defaultStateDirectory(host.env);
  const threadId = strFlag(f, "--thread");
  const clearAll = boolFlag(f, "--all");

  if (!clearAll && threadId === null) {
    return usageFail(prog, CLEAR_USAGE(prog), "pass --thread ID or --all", host);
  }

  const removed = await withResumeLock(stateDir, () => {
    const queue = readQueue(stateDir);
    const kept = clearAll ? [] : queue.filter((e) => e.threadId !== threadId);
    const count = queue.length - kept.length;
    writeQueue(stateDir, kept);

    const state = readState(stateDir);
    let stateChanged = false;
    for (const rec of listPendingAuth(stateDir)) {
      if (clearAll) {
        clearPendingAuth(stateDir, rec.provider);
        delete state.lastAuthNotifiedAt[rec.provider];
        stateChanged = true;
      } else if (threadId !== null && rec.threadIds.includes(threadId)) {
        const remainingThreads = rec.threadIds.filter((id) => id !== threadId);
        if (remainingThreads.length === 0) {
          clearPendingAuth(stateDir, rec.provider);
          delete state.lastAuthNotifiedAt[rec.provider];
          stateChanged = true;
        } else {
          writePendingAuth(stateDir, { ...rec, threadIds: remainingThreads });
        }
      }
    }
    if (clearAll) {
      state.lastAuthNotifiedAt = {};
      stateChanged = true;
    }
    if (stateChanged) {
      writeState(stateDir, state, host.now());
    }
    return count;
  });

  if (boolFlag(f, "--json")) {
    host.stdout(`${dumps({ removed })}\n`);
  } else {
    host.stdout(`agent-pace resume: removed ${numberText(removed)} entry(s)\n`);
  }
  return 0;
}

export async function resumeMain(argv: readonly string[], prog: string, host: Host): Promise<number> {
  const sub = argv[0];
  if (sub === "-h" || sub === "--help") {
    host.stdout(ROOT_HELP(prog));
    return 0;
  }
  if (sub === undefined) {
    return usageFail(prog, ROOT_USAGE(prog), "the following arguments are required: subcommand", host);
  }
  const subProg = `${prog} ${sub}`;
  if (sub === "enqueue") {
    return runEnqueue(argv.slice(1), subProg, host);
  }
  if (sub === "drain") {
    return runDrain(argv.slice(1), subProg, host);
  }
  if (sub === "status") {
    return runStatus(argv.slice(1), subProg, host);
  }
  if (sub === "clear") {
    return runClear(argv.slice(1), subProg, host);
  }
  return usageFail(
    prog,
    ROOT_USAGE(prog),
    `invalid choice: ${stringRepr(sub)} (choose from 'enqueue', 'drain', 'status', 'clear')`,
    host,
  );
}
