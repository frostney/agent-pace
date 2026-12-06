// Read-only T3 Code state inspection and `t3` CLI invocation for `agent-pace resume`.
// Uses Bun's built-in SQLite in read-only mode (no runtime dependencies) and the documented
// `t3 thread show` / `t3 thread send` commands.

import { Database } from "bun:sqlite";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { commandLine, type Host, homeDirectory, hostEnv } from "./host.ts";
import { numberText } from "./python-format.ts";
import { isRecord } from "./python-json.ts";
import { isAutoResumeMessage, redactUrls } from "./resume-parse.ts";
import { parseIso } from "./time-format.ts";

export interface ScannedT3Failure {
  readonly threadId: string;
  readonly runId: string;
  readonly provider: string;
  readonly completedAt: number;
  readonly failureClass: string | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly resetAt: number | null;
  readonly limitRecoveryArmed: boolean;
  readonly settled: boolean;
}

export type ThreadSkipReason =
  | "thread_archived_or_deleted"
  | "thread_settled"
  | "thread_running"
  | "thread_already_resumed"
  | "t3_limit_recovery_armed"
  | "user_posted_since_error"
  | "thread_not_found";

export type ThreadInspection =
  | { readonly action: "proceed" }
  | { readonly action: "skip"; readonly reason: ThreadSkipReason };

const ACTIVE_RUN_STATUSES = new Set(["queued", "preparing", "starting", "running", "waiting"]);

interface UserMessageCheck {
  readonly createdAt: number | null;
  readonly createdBy: string | null;
  readonly text: string;
}

function userPostedAfter(messages: readonly UserMessageCheck[], failedAtSec: number): boolean {
  for (const msg of messages) {
    if (msg.createdAt === null || msg.createdAt <= failedAtSec + 1) {
      continue;
    }
    if (isAutoResumeMessage(msg.text)) {
      continue;
    }
    if (msg.createdBy === "user" || msg.createdBy === null) {
      return true;
    }
  }
  return false;
}

export function normalizeProvider(raw: string | null | undefined): string {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "claudeagent" || lower === "claude-code" || lower === "claude_code" || lower === "claude") {
    return "claude";
  }
  if (lower === "codex" || lower === "openai") {
    return "codex";
  }
  if (lower === "antigravity" || lower === "gemini") {
    return "antigravity";
  }
  return lower || "unknown";
}

export function t3HomeDirectory(env: Host["env"], explicit?: string | null): string {
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const fromEnv = env.T3CODE_HOME;
  if (fromEnv && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  return join(homeDirectory(env), ".t3");
}

function t3StateDbPath(t3Home: string): string {
  return join(t3Home, "userdata", "statev2.sqlite");
}

function t3SettingsPath(t3Home: string): string {
  return join(t3Home, "userdata", "settings.json");
}

/**
 * Returns true when T3 Code's own `autoResumeLimitedThreads` recovery worker is enabled in
 * `userdata/settings.json`. Read-only; missing or malformed settings default to false.
 */
export function readT3AutoResumeEnabled(t3Home: string): boolean {
  const path = t3SettingsPath(t3Home);
  if (!existsSync(path)) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) && parsed.autoResumeLimitedThreads === true;
  } catch {
    return false;
  }
}

interface ThreadPayloadInfo {
  readonly settledOverride: string | null;
  readonly limitRecoveryRunId: string | null;
  readonly limitRecoveryAutoResume: boolean;
}

function parseThreadPayload(raw: string | null | undefined): ThreadPayloadInfo {
  if (!raw) {
    return { settledOverride: null, limitRecoveryRunId: null, limitRecoveryAutoResume: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { settledOverride: null, limitRecoveryRunId: null, limitRecoveryAutoResume: false };
    }
    const settledOverride = typeof parsed.settledOverride === "string" ? parsed.settledOverride : null;
    const rec = isRecord(parsed.limitRecovery) ? parsed.limitRecovery : null;
    const limitRecoveryRunId = rec && typeof rec.runId === "string" ? rec.runId : null;
    const limitRecoveryAutoResume = rec !== null && rec.autoResume === true;
    return { settledOverride, limitRecoveryRunId, limitRecoveryAutoResume };
  } catch {
    return { settledOverride: null, limitRecoveryRunId: null, limitRecoveryAutoResume: false };
  }
}

function threadsTableHasPayloadJson(db: Database): boolean {
  try {
    const cols = db.query("PRAGMA table_info(orchestration_v2_projection_threads)").all() as {
      name?: unknown;
    }[];
    return cols.some((c) => c.name === "payload_json");
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the `t3` executable path: explicit flag, T3CODE_CLI_PATH, PATH lookup, then ~/.t3/bin/t3.
 */
export function resolveT3Cli(host: Host, explicit?: string | null): string | null {
  if (explicit && explicit.trim().length > 0) {
    const trimmed = explicit.trim();
    return isExecutableFile(trimmed) ? trimmed : null;
  }
  const fromEnv = host.env.T3CODE_CLI_PATH;
  if (fromEnv && isExecutableFile(fromEnv)) {
    return fromEnv;
  }
  const onPath = commandLine("t3", [], host);
  if (onPath?.cmd[0]) {
    return onPath.cmd[0];
  }
  const fallback = join(homeDirectory(host.env), ".t3", "bin", "t3");
  return isExecutableFile(fallback) ? fallback : null;
}

function openT3DbReadOnly(t3Home: string): Database | null {
  const path = t3StateDbPath(t3Home);
  if (!existsSync(path)) {
    return null;
  }
  try {
    return new Database(path, { readonly: true });
  } catch {
    return null;
  }
}

function parseIsoOrNull(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  try {
    return parseIso(raw.trim().replaceAll("Z", "+00:00"));
  } catch {
    return null;
  }
}

/**
 * Looks up a T3 thread ID by native provider session ID when T3CODE_THREAD_ID is absent.
 */
export function lookupThreadBySessionId(t3Home: string, sessionId: string): string | null {
  if (!sessionId.trim()) {
    return null;
  }
  const db = openT3DbReadOnly(t3Home);
  if (db === null) {
    return null;
  }
  try {
    try {
      const row = db
        .query(
          `SELECT thread_id FROM orchestration_v2_projection_run_attempts
           WHERE json_extract(payload_json, '$.nativeThreadId') = ?1
           ORDER BY rowid DESC LIMIT 1`,
        )
        .get(sessionId) as { thread_id?: unknown } | null;
      if (typeof row?.thread_id === "string" && row.thread_id) {
        return row.thread_id;
      }
    } catch {
      // table or column may not exist on older versions
    }
    try {
      const row = db
        .query(
          `SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
           WHERE provider_session_id = ?1
           LIMIT 1`,
        )
        .get(sessionId) as { thread_id?: unknown } | null;
      if (typeof row?.thread_id === "string" && row.thread_id) {
        return row.thread_id;
      }
    } catch {
      // ignore missing table
    }
    return null;
  } finally {
    db.close();
  }
}

/**
 * Scans local T3 read-only SQLite for active (non-archived, non-deleted) threads whose latest
 * run failed after `sinceEpochSec`. Covers Claude, Codex, and Antigravity runs uniformly.
 */
export function scanFailedT3Runs(t3Home: string, sinceEpochSec: number, host?: Host): ScannedT3Failure[] {
  const db = openT3DbReadOnly(t3Home);
  if (db === null) {
    return [];
  }
  try {
    const hasThreadPayload = threadsTableHasPayloadJson(db);
    const threadPayloadCol = hasThreadPayload ? ", t.payload_json AS thread_payload_json" : "";
    const rows = db
      .query(
        `SELECT t.thread_id, r.run_id, r.provider, r.completed_at, ti.payload_json${threadPayloadCol}
         FROM orchestration_v2_projection_threads t
         JOIN orchestration_v2_projection_runs r ON r.thread_id = t.thread_id
         LEFT JOIN orchestration_v2_projection_turn_items ti
           ON ti.run_id = r.run_id AND ti.type = 'error'
         WHERE t.deleted_at IS NULL
           AND t.archived_at IS NULL
           AND r.status = 'failed'
           AND r.completed_at IS NOT NULL
           AND r.ordinal = (
             SELECT MAX(r2.ordinal)
             FROM orchestration_v2_projection_runs r2
             WHERE r2.thread_id = t.thread_id
           )
         ORDER BY r.completed_at ASC`,
      )
      .all() as {
      thread_id: string;
      run_id: string;
      provider: string;
      completed_at: string;
      payload_json: string | null;
      thread_payload_json?: string | null;
    }[];

    const byRun = new Map<string, ScannedT3Failure>();
    for (const row of rows) {
      const completedAt = parseIsoOrNull(row.completed_at);
      if (completedAt === null || completedAt <= sinceEpochSec) {
        continue;
      }
      const threadInfo = parseThreadPayload(row.thread_payload_json);
      const limitRecoveryArmed =
        threadInfo.limitRecoveryAutoResume && threadInfo.limitRecoveryRunId === row.run_id;
      const settled = threadInfo.settledOverride === "settled";
      let failureClass: string | null = null;
      let code: string | null = null;
      let message: string | null = null;
      let resetAt: number | null = null;
      if (row.payload_json) {
        try {
          const parsed: unknown = JSON.parse(row.payload_json);
          const failure = isRecord(parsed) && isRecord(parsed.failure) ? parsed.failure : null;
          if (failure) {
            failureClass = typeof failure.class === "string" ? failure.class : null;
            code = typeof failure.code === "string" ? failure.code : null;
            message = typeof failure.message === "string" ? failure.message : null;
            resetAt = parseIsoOrNull(failure.resetAt);
          }
        } catch {
          // malformed item JSON; keep run with null details
        }
      }
      const existing = byRun.get(row.run_id);
      if (!existing || (message !== null && existing.message === null)) {
        byRun.set(row.run_id, {
          threadId: row.thread_id,
          runId: row.run_id,
          provider: normalizeProvider(row.provider),
          completedAt,
          failureClass,
          code,
          message,
          resetAt,
          limitRecoveryArmed,
          settled,
        });
      }
    }
    return [...byRun.values()];
  } catch (error) {
    if (host) {
      const msg = error instanceof Error ? error.message : String(error);
      host.stderr(`agent-pace resume: T3 SQLite scan skipped (${msg})\n`);
    }
    return [];
  } finally {
    db.close();
  }
}

/**
 * Fast read-only SQLite thread state check. Returns null when the DB is absent or does not contain
 * the thread, signalling the caller to fall back to `t3 thread show` if needed.
 */
export function inspectViaSqlite(
  t3Home: string,
  threadId: string,
  failedAtSec: number,
  runId: string | null,
): ThreadInspection | null {
  const db = openT3DbReadOnly(t3Home);
  if (db === null) {
    return null;
  }
  try {
    const hasThreadPayload = threadsTableHasPayloadJson(db);
    const threadPayloadCol = hasThreadPayload ? ", payload_json" : "";
    const thread = db
      .query(
        `SELECT archived_at, deleted_at${threadPayloadCol} FROM orchestration_v2_projection_threads WHERE thread_id = ?1`,
      )
      .get(threadId) as {
      archived_at: string | null;
      deleted_at: string | null;
      payload_json?: string | null;
    } | null;
    if (thread === null) {
      return null;
    }
    if (thread.archived_at !== null || thread.deleted_at !== null) {
      return { action: "skip", reason: "thread_archived_or_deleted" };
    }
    const threadInfo = parseThreadPayload(thread.payload_json);
    if (threadInfo.settledOverride === "settled") {
      return { action: "skip", reason: "thread_settled" };
    }

    const active = db
      .query(
        `SELECT status FROM orchestration_v2_projection_runs
         WHERE thread_id = ?1
         ORDER BY ordinal DESC LIMIT 5`,
      )
      .all(threadId) as { status: string }[];
    if (active.some((r) => ACTIVE_RUN_STATUSES.has(r.status))) {
      return { action: "skip", reason: "thread_running" };
    }

    const msgs = db
      .query(
        `SELECT created_at, payload_json FROM orchestration_v2_projection_messages
         WHERE thread_id = ?1 AND role = 'user'
         ORDER BY created_at DESC LIMIT 20`,
      )
      .all(threadId) as { created_at: string; payload_json: string }[];
    const parsedMsgs: UserMessageCheck[] = msgs.map((msg) => {
      let createdBy: string | null = null;
      let text = "";
      try {
        const parsed: unknown = JSON.parse(msg.payload_json);
        if (isRecord(parsed)) {
          createdBy = typeof parsed.createdBy === "string" ? parsed.createdBy : null;
          text = typeof parsed.text === "string" ? parsed.text : "";
        }
      } catch {
        // treat unreadable payload conservatively as user text
      }
      return { createdAt: parseIsoOrNull(msg.created_at), createdBy, text };
    });
    if (userPostedAfter(parsedMsgs, failedAtSec)) {
      return { action: "skip", reason: "user_posted_since_error" };
    }

    const latestRun = db
      .query(
        `SELECT run_id, status, requested_at FROM orchestration_v2_projection_runs
         WHERE thread_id = ?1
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(threadId) as { run_id: string; status: string; requested_at: string } | null;
    if (latestRun !== null) {
      if (
        threadInfo.limitRecoveryAutoResume &&
        threadInfo.limitRecoveryRunId !== null &&
        latestRun.status === "failed" &&
        (runId === null
          ? latestRun.run_id === threadInfo.limitRecoveryRunId
          : runId === threadInfo.limitRecoveryRunId)
      ) {
        return { action: "skip", reason: "t3_limit_recovery_armed" };
      }
      const reqAt = parseIsoOrNull(latestRun.requested_at);
      if (runId !== null && latestRun.run_id !== runId && latestRun.status !== "failed") {
        return { action: "skip", reason: "thread_already_resumed" };
      }
      if (reqAt !== null && reqAt > failedAtSec + 1 && latestRun.status !== "failed") {
        return { action: "skip", reason: "thread_already_resumed" };
      }
    }

    return { action: "proceed" };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

const THREAD_NOT_FOUND_RE =
  /\b(?:thread\b[^\n]{0,40}\b(?:not found|does not exist)|unknown thread|no such thread)\b/i;

function inspectViaCli(
  t3Cli: string,
  t3Home: string,
  explicitT3Home: boolean,
  threadId: string,
  failedAtSec: number,
  runId: string | null,
  host: Host,
): ThreadInspection {
  const args = ["thread", "show", "--json", "--messages", "5"];
  if (explicitT3Home) {
    args.push("--base-dir", t3Home);
  }
  args.push("--", threadId);
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync([t3Cli, ...args], {
      env: hostEnv(host),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
  } catch {
    return { action: "proceed" };
  }
  if (result.exitCode !== 0) {
    const errText = result.stderr?.toString("utf8") ?? "";
    if (THREAD_NOT_FOUND_RE.test(errText)) {
      return { action: "skip", reason: "thread_not_found" };
    }
    return { action: "proceed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout?.toString("utf8") ?? "");
  } catch {
    return { action: "proceed" };
  }
  if (!isRecord(parsed)) {
    return { action: "proceed" };
  }
  const thread = isRecord(parsed.thread) ? parsed.thread : null;
  if (thread) {
    if (thread.archived === true) {
      return { action: "skip", reason: "thread_archived_or_deleted" };
    }
    const status = typeof thread.status === "string" ? thread.status : "";
    if (ACTIVE_RUN_STATUSES.has(status)) {
      return { action: "skip", reason: "thread_running" };
    }
    const latestRunId = typeof thread.latestRunId === "string" ? thread.latestRunId : null;
    if (runId !== null && latestRunId !== null && latestRunId !== runId && status !== "failed") {
      return { action: "skip", reason: "thread_already_resumed" };
    }
  }
  const rawMessages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const parsedMsgs: UserMessageCheck[] = [];
  for (const msg of rawMessages) {
    if (!isRecord(msg) || msg.role !== "user") {
      continue;
    }
    parsedMsgs.push({
      createdAt: parseIsoOrNull(msg.createdAt),
      createdBy: typeof msg.createdBy === "string" ? msg.createdBy : null,
      text: typeof msg.text === "string" ? msg.text : "",
    });
  }
  if (userPostedAfter(parsedMsgs, failedAtSec)) {
    return { action: "skip", reason: "user_posted_since_error" };
  }
  return { action: "proceed" };
}

/**
 * Checks whether a queued T3 thread should still be resumed or skipped (e.g. user posted since
 * error, thread is running, archived, deleted, or already resumed).
 */
export function inspectT3ThreadState(
  t3Home: string,
  explicitT3Home: boolean,
  threadId: string,
  failedAtSec: number,
  runId: string | null,
  t3Cli: string | null,
  host: Host,
): ThreadInspection {
  const fromDb = inspectViaSqlite(t3Home, threadId, failedAtSec, runId);
  if (fromDb !== null && fromDb.action === "skip") {
    return fromDb;
  }
  if (t3Cli !== null) {
    return inspectViaCli(t3Cli, t3Home, explicitT3Home, threadId, failedAtSec, runId, host);
  }
  return fromDb ?? { action: "proceed" };
}

export interface SendResult {
  readonly ok: boolean;
  readonly detail: string | null;
}

/**
 * Sends a resume prompt to a T3 thread via `t3 thread send <thread> <message>`.
 */
export function sendT3Resume(
  t3Cli: string,
  t3Home: string,
  explicitT3Home: boolean,
  threadId: string,
  message: string,
  host: Host,
): SendResult {
  const args = ["thread", "send"];
  if (explicitT3Home) {
    args.push("--base-dir", t3Home);
  }
  args.push("--", threadId, message);
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync([t3Cli, ...args], {
      env: hostEnv(host),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: redactUrls(`t3 thread send failed to start: ${msg}`) };
  }
  if (result.exitedDueToTimeout) {
    return { ok: false, detail: "t3 thread send timed out after 30s" };
  }
  if (result.exitCode !== 0) {
    const err =
      (result.stderr?.toString("utf8") ?? "").trim() || (result.stdout?.toString("utf8") ?? "").trim();
    return {
      ok: false,
      detail: redactUrls(err || `t3 thread send exited ${numberText(result.exitCode ?? 1)}`),
    };
  }
  return { ok: true, detail: null };
}
