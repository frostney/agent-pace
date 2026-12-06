// Tests for `agent-pace resume`: reset-time parsing (hub 429 durations, session clock times,
// weekly dates, ISO), error classification, StopFailure hook enqueue (including non-T3 gap),
// paced draining across bursts, skipping threads where the user posted, backoff retries,
// `claude update` on client-version errors, OAuth expiry secret-prompt handoff, and read-only
// T3 SQLite scanning for Claude, Codex, and Antigravity failed runs.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import type { Host } from "../src/host.ts";
import {
  backoffSeconds,
  classifyFailure,
  extractSignInUrl,
  formatResumeMessage,
  isAutoResumeMessage,
  parseResetTime,
  parseSinceTime,
  redactUrls,
} from "../src/resume-parse.ts";
import { isoUtc } from "../src/time-format.ts";
import { Case, iso, NOW } from "./harness.ts";

let c: Case;

beforeEach(() => {
  c = new Case();
});

afterEach(() => {
  c.cleanup();
});

function createT3Db(t3Home: string): Database {
  const userdata = join(t3Home, "userdata");
  mkdirSync(userdata, { recursive: true });
  const db = new Database(join(userdata, "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL,
      root_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      provider_turn_id TEXT,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_provider_session_bindings (
      provider_session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (provider_session_id, thread_id)
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  return db;
}

function makeStubT3(
  dir: string,
  logFile: string,
  options: { showJson?: Record<string, unknown>; failSend?: boolean } = {},
): string {
  const path = join(dir, "t3");
  const showFile = join(dir, "t3-show.json");
  if (options.showJson) {
    writeFileSync(showFile, JSON.stringify(options.showJson));
  }
  const script = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "thread" && args[1] === "show") {
  const threadId = args[args.length - 1];
  if (existsSync(${JSON.stringify(showFile)})) {
    const map = JSON.parse(readFileSync(${JSON.stringify(showFile)}, "utf8"));
    if (map[threadId]) {
      process.stdout.write(JSON.stringify(map[threadId]) + "\\n");
      process.exit(0);
    }
  }
  process.stdout.write(JSON.stringify({ thread: { threadId, status: "failed", archived: false }, messages: [] }) + "\\n");
  process.exit(0);
}
if (args[0] === "thread" && args[1] === "send") {
  if (${options.failSend ? "true" : "false"}) {
    process.stderr.write("t3 server unavailable\\n");
    process.exit(1);
  }
  process.exit(0);
}
process.exit(2);
`;
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

async function runResume(
  caseObj: Case,
  args: readonly string[],
  extra: { stdin?: string; env?: Record<string, string | undefined>; prog?: string } = {},
): Promise<{ out: string; err: string; status: number; sleeps: number[] }> {
  let out = "";
  let err = "";
  const sleeps: number[] = [];
  const base = caseObj.host();
  const host: Host = {
    ...base,
    env: { ...base.env, ...extra.env },
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    readStdin: () => extra.stdin ?? "",
    sleep: async (seconds) => {
      sleeps.push(seconds);
      caseObj.clock += seconds;
    },
  };
  const status = await main(["resume", ...args], extra.prog ?? "agent-pace", host);
  return { out, err, status, sleeps };
}

describe("ResumeParse", () => {
  test("parses hub 429 durations and Retry-After headers", () => {
    const t0 = 1765000000;
    expect(parseResetTime("HTTP 429 Too Many Requests; Retry-After: 120", t0, "UTC")).toEqual({
      resetAt: t0 + 120,
      kind: "duration",
    });
    expect(parseResetTime("Rate limited, try again in 3m 20s", t0, "UTC")).toEqual({
      resetAt: t0 + 200,
      kind: "duration",
    });
    expect(parseResetTime("Pool cooling down, resets in 2h 15m", t0, "UTC")).toEqual({
      resetAt: t0 + 2 * 3600 + 15 * 60,
      kind: "duration",
    });
    expect(parseResetTime("cooldown 45s", t0, "UTC")).toEqual({
      resetAt: t0 + 45,
      kind: "duration",
    });
  });

  test("parses session clock times and rolls over to next day when already passed", () => {
    // 2026-12-05T14:00:00Z
    const t0 = Date.UTC(2026, 11, 5, 14, 0, 0) / 1000;
    const sameDay = parseResetTime("You've hit your limit · resets 5pm (UTC)", t0, "UTC");
    expect(sameDay).toEqual({
      resetAt: Date.UTC(2026, 11, 5, 17, 0, 0) / 1000,
      kind: "clock",
    });

    const nextDay = parseResetTime("You've hit your limit · resets 11am (UTC)", t0, "UTC");
    expect(nextDay).toEqual({
      resetAt: Date.UTC(2026, 11, 6, 11, 0, 0) / 1000,
      kind: "clock",
    });

    // Europe/Berlin in December is CET (UTC+1): 16:30 CET == 15:30 UTC
    const berlin = parseResetTime("You've hit your limit · resets 4:30pm (Europe/Berlin)", t0, "UTC");
    expect(berlin).toEqual({
      resetAt: Date.UTC(2026, 11, 5, 15, 30, 0) / 1000,
      kind: "clock",
    });

    const h24 = parseResetTime("Limit reached, resets at 18:15 UTC", t0, "UTC");
    expect(h24).toEqual({
      resetAt: Date.UTC(2026, 11, 5, 18, 15, 0) / 1000,
      kind: "clock",
    });
  });

  test("parses weekly dates with or without clock times and year rollover", () => {
    const t0 = Date.UTC(2026, 11, 5, 14, 0, 0) / 1000;
    expect(parseResetTime("You've hit your limit · resets Dec 10, 2pm (UTC)", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2026, 11, 10, 14, 0, 0) / 1000,
      kind: "date",
    });
    expect(parseResetTime("resets Dec 10 at 10:03am (UTC)", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2026, 11, 10, 10, 3, 0) / 1000,
      kind: "date",
    });
    expect(parseResetTime("spend limit reached · resets Jan 4", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2027, 0, 4, 0, 0, 0) / 1000,
      kind: "date",
    });
    expect(parseResetTime("resets 10 Dec 14:00 UTC", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2026, 11, 10, 14, 0, 0) / 1000,
      kind: "date",
    });
    expect(parseResetTime("resets 2026-12-10", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2026, 11, 10, 0, 0, 0) / 1000,
      kind: "date",
    });
  });

  test("handles edge-case durations, clock/date priority, and --scan-since lookback", () => {
    const t0 = Date.UTC(2026, 11, 5, 12, 0, 0) / 1000;
    expect(parseResetTime("retrying in 500ms", t0, "UTC")).toEqual({
      resetAt: t0 + 1,
      kind: "duration",
    });
    expect(parseResetTime("in 5h window, resets 3am (UTC)", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2026, 11, 6, 3, 0, 0) / 1000,
      kind: "clock",
    });
    expect(parseResetTime("after 2 retries, resets 5pm (UTC)", t0, "UTC")).toEqual({
      resetAt: Date.UTC(2026, 11, 5, 17, 0, 0) / 1000,
      kind: "clock",
    });
    expect(parseResetTime("resets in 3 months", t0, "UTC")).toBeNull();
    expect(parseSinceTime("2h", t0, "UTC")).toBe(t0 - 7200);
    expect(parseSinceTime("2026-12-05", t0, "UTC")).toBe(Date.UTC(2026, 11, 5, 0, 0, 0) / 1000);
    expect(parseSinceTime("2026-12-05T10:30:00Z", t0, "UTC")).toBe(Date.UTC(2026, 11, 5, 10, 30, 0) / 1000);
  });

  test("classifies errors, extracts sign-in URLs, and marks auto-resume prompts", () => {
    expect(classifyFailure({ error: "rate_limit" })).toBe("rate_limit");
    expect(classifyFailure({ error: "rate_limit", details: "update Claude Code or unauthorized" })).toBe(
      "rate_limit",
    );
    expect(classifyFailure({ error: "unknown", details: "something completely unrelated" })).toBe(
      "non_retryable",
    );
    expect(redactUrls("visit http://a.test/x and https://b.test/y")).toBe(
      "visit <redacted-url> and <redacted-url>",
    );
    expect(classifyFailure({ error: "billing_error", details: "spend limit reached" })).toBe("rate_limit");
    expect(classifyFailure({ error: "overloaded" })).toBe("rate_limit");
    expect(classifyFailure({ error: "server_error", details: "HTTP 503" })).toBe("network");
    expect(
      classifyFailure({ failureClass: "transport_error", details: "Connection refused (ECONNREFUSED)" }),
    ).toBe("network");
    expect(
      classifyFailure({
        failureClass: "provider_error",
        details: "Antigravity stopped this turn because of an error.",
      }),
    ).toBe("network");
    expect(
      classifyFailure({
        error: "invalid_request",
        details: "version_too_old: run `claude update` to upgrade",
      }),
    ).toBe("client_version");
    expect(classifyFailure({ error: "authentication_failed" })).toBe("oauth_expired");
    expect(classifyFailure({ error: "invalid_request", details: "prompt is too long" })).toBe(
      "non_retryable",
    );
    expect(classifyFailure({ code: "cyberPolicy", details: "flagged for possible cybersecurity risk" })).toBe(
      "non_retryable",
    );
    expect(classifyFailure({ error: "max_output_tokens" })).toBe("max_output_tokens");

    expect(extractSignInUrl("Please sign in at https://example.com/oauth/authorize?code=1.")).toBe(
      "https://example.com/oauth/authorize?code=1",
    );
    const msg = formatResumeMessage("rate_limit", "abc12345");
    expect(msg).toBe("[agent-pace:auto-resume reason=rate_limit id=abc12345] Continue where you left off.");
    expect(isAutoResumeMessage(msg)).toBe(true);
    expect(isAutoResumeMessage("Continue where you left off.")).toBe(false);
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(60);
    expect(backoffSeconds(3)).toBe(120);
    expect(backoffSeconds(10)).toBe(900);
  });
});

describe("ResumeQueueAndDrain", () => {
  test("StopFailure hook enqueues from stdin and waits until parsed reset passes", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    const hookPayload = JSON.stringify({
      hook_event_name: "StopFailure",
      session_id: "sess-1",
      error: "rate_limit",
      error_details: "HTTP 429; try again in 2m",
    });

    const enq = await runResume(c, ["enqueue", "--state", c.state, "--t3-home", t3Home, "--json"], {
      stdin: hookPayload,
      env: { T3CODE_THREAD_ID: "thread-1" },
    });
    expect(enq.status).toBe(0);
    const enqJson = JSON.parse(enq.out);
    expect(enqJson.action).toBe("enqueued");
    expect(enqJson.entry.threadId).toBe("thread-1");
    expect(enqJson.entry.category).toBe("rate_limit");
    expect(enqJson.entry.resetKind).toBe("duration");

    // Before reset passes (NOW + 60s < NOW + 125s): deferred, nothing sent.
    c.clock += 60;
    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(d1.status).toBe(0);
    const d1Json = JSON.parse(d1.out);
    expect(d1Json.sent).toEqual([]);
    expect(d1Json.deferred).toHaveLength(1);
    expect(d1Json.deferred[0].reason).toBe("waiting_for_reset");

    // After reset passes (NOW + 130s): sends resume with audit marker.
    c.clock += 70;
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(d2.status).toBe(0);
    const d2Json = JSON.parse(d2.out);
    expect(d2Json.sent).toEqual([{ threadId: "thread-1", provider: "claude", category: "rate_limit" }]);
    expect(d2Json.remaining).toBe(0);

    const calls = readFileSync(t3Log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    const sendCall = calls.find((a) => a[0] === "thread" && a[1] === "send");
    expect(sendCall).toBeDefined();
    expect(sendCall?.slice(0, 5)).toEqual(["thread", "send", "--base-dir", t3Home, "--"]);
    expect(sendCall?.[5]).toBe("thread-1");
    expect(sendCall?.[6]).toContain("[agent-pace:auto-resume reason=rate_limit");
    expect(sendCall?.[6]).toContain("Continue where you left off.");
  });

  test("desktop-app / non-T3 session is logged as unresumable without failing the hook", async () => {
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });
    const hookPayload = JSON.stringify({
      hook_event_name: "StopFailure",
      session_id: "desktop-sess-99",
      error: "rate_limit",
      error_details: "resets 5pm (UTC)",
    });

    const enq = await runResume(c, ["enqueue", "--state", c.state, "--t3-home", t3Home, "--json"], {
      stdin: hookPayload,
      env: { T3CODE_THREAD_ID: undefined },
    });
    expect(enq.status).toBe(0);
    const parsed = JSON.parse(enq.out);
    expect(parsed.action).toBe("unresumable");
    expect(parsed.reason).toBe("no_t3_thread_desktop_or_cli_gap");

    const history = readFileSync(join(c.state, "resume-history.jsonl"), "utf8");
    expect(history).toContain("no_t3_thread_desktop_or_cli_gap");
  });

  test("paces a burst of 21 threads across drains instead of resuming all at once", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    for (let i = 1; i <= 21; i++) {
      await runResume(c, [
        "enqueue",
        "--no-stdin",
        "--state",
        c.state,
        "--t3-home",
        t3Home,
        "--thread",
        `thread-${i}`,
        "--provider",
        "antigravity",
        "--error",
        "server_error",
      ]);
    }

    // Advance past initial 30s network backoff.
    c.clock += 40;
    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--max-per-drain",
      "2",
      "--stagger",
      "30",
      "--no-scan-t3",
      "--json",
    ]);
    expect(d1.status).toBe(0);
    const r1 = JSON.parse(d1.out);
    expect(r1.sent).toHaveLength(2);
    expect(r1.sent[0].threadId).toBe("thread-1");
    expect(r1.sent[1].threadId).toBe("thread-2");
    expect(r1.remaining).toBe(19);
    // Stagger sleep happened between thread-1 and thread-2.
    expect(d1.sleeps).toEqual([30]);

    // Immediate next drain inside stagger window defers.
    c.clock += 5;
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--max-per-drain",
      "2",
      "--stagger",
      "30",
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(d2.out).sent).toHaveLength(0);
    expect(JSON.parse(d2.out).remaining).toBe(19);

    // After stagger passes, next 2 threads resume.
    c.clock += 30;
    const d3 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--max-per-drain",
      "2",
      "--stagger",
      "30",
      "--no-scan-t3",
      "--json",
    ]);
    const r3 = JSON.parse(d3.out);
    expect(r3.sent).toHaveLength(2);
    expect(r3.sent[0].threadId).toBe("thread-3");
    expect(r3.sent[1].threadId).toBe("thread-4");
    expect(r3.remaining).toBe(17);
  });

  test("skips a thread if the user posted in it since the error", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    const db = createT3Db(t3Home);

    db.query(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES (?1, 'p1', 'T', 'claudeAgent', 'full-access', 'default', ?2, ?2, '{}')`,
    ).run("thread-human", isoUtc(NOW - 300));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
       VALUES ('run-1', 'thread-human', 1, 'claudeAgent', 'failed', ?1, ?2, '{}')`,
    ).run(isoUtc(NOW - 60), isoUtc(NOW));

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "thread-human",
      "--provider",
      "claude",
      "--error",
      "server_error",
      "--run-id",
      "run-1",
    ]);

    // Human posts a follow-up message 10s after the failure.
    db.query(
      `INSERT INTO orchestration_v2_projection_messages
       (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
       VALUES ('m2', 'thread-human', NULL, 'user', 0, ?1, ?1, ?2)`,
    ).run(isoUtc(NOW + 10), JSON.stringify({ createdBy: "user", text: "Actually do X instead" }));
    db.close();

    c.clock += 60;
    const drain = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    const res = JSON.parse(drain.out);
    expect(res.sent).toEqual([]);
    expect(res.skipped).toEqual([{ threadId: "thread-human", reason: "user_posted_since_error" }]);
    expect(res.remaining).toBe(0);
    expect(existsSync(t3Log)).toBe(false);
  });

  test("waits while Claude window is at 100% limit even without a parsed reset, then resumes after reset", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    // Claude 5h window is at 100% until NOW + 300.
    c.claude.five_hour = { utilization: 100, resets_at: iso(NOW + 300) };

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "thread-limit",
      "--provider",
      "claude",
      "--error",
      "rate_limit",
      "--details",
      "Claude API rate limit reached. Try again later.",
    ]);

    c.clock += 120;
    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    const r1 = JSON.parse(d1.out);
    expect(r1.sent).toEqual([]);
    expect(r1.deferred[0].reason).toBe("provider_at_limit");

    // Window resets and drops back to 5%.
    c.clock += 250;
    c.claude.five_hour = { utilization: 5, resets_at: iso(c.clock + 18000) };
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    const r2 = JSON.parse(d2.out);
    expect(r2.sent).toEqual([{ threadId: "thread-limit", provider: "claude", category: "rate_limit" }]);
  });

  test("client-version error runs `claude update` before sending resume", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    const updateLog = join(c.dir, "claude-update.log");
    const fakeClaude = join(join(c.dir, "bin"), "claude");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(updateLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "--version") { console.log("2.1.336 (Claude Code)"); process.exit(0); }
if (args[0] === "update") { console.log("Updated"); process.exit(0); }
process.exit(0);
`,
    );
    chmodSync(fakeClaude, 0o755);

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "thread-ver",
      "--provider",
      "claude",
      "--error",
      "invalid_request",
      "--details",
      "version_too_old: run `claude update` to upgrade",
    ]);

    const drain = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    const res = JSON.parse(drain.out);
    expect(res.updated).toBe(true);
    expect(res.sent).toEqual([{ threadId: "thread-ver", provider: "claude", category: "client_version" }]);
    expect(readFileSync(updateLog, "utf8")).toContain('["update"]');
  });

  test("OAuth expiry notifies via 0600 pending-auth file without posting URL, and resumes after auth recovers", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    const notifyLog = join(c.dir, "auth-notify.log");
    const notifyScript = join(join(c.dir, "bin"), "auth-notify");
    writeFileSync(
      notifyScript,
      `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const file = process.argv[2];
appendFileSync(${JSON.stringify(notifyLog)}, file + "\\n" + readFileSync(file, "utf8"));
`,
    );
    chmodSync(notifyScript, 0o755);

    // Claude usage endpoint rejects expired OAuth token with 401.
    c.claudeResponse = () => new Response("", { status: 401, statusText: "Unauthorized" });

    const secretUrl = "https://auth.example.com/oauth/login?state=secret123";
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "thread-auth",
      "--provider",
      "claude",
      "--error",
      "authentication_failed",
      "--details",
      `OAuth token has expired. Sign in at ${secretUrl}`,
    ]);

    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--auth-notify",
      notifyScript,
      "--no-scan-t3",
      "--json",
    ]);
    const r1 = JSON.parse(d1.out);
    expect(r1.sent).toEqual([]);
    expect(r1.auth_notified).toEqual(["claude"]);
    // Sign-in URL must never appear in stdout/stderr or any t3 send call.
    expect(d1.out).not.toContain(secretUrl);
    expect(d1.err).not.toContain(secretUrl);
    const t3CallsBeforeAuth = existsSync(t3Log) ? readFileSync(t3Log, "utf8") : "";
    expect(t3CallsBeforeAuth).not.toContain('"send"');
    expect(t3CallsBeforeAuth).not.toContain(secretUrl);

    // Pending-auth file is 0600 and holds the URL for the secret-prompt helper.
    const authFile = join(c.state, "pending-auth", "claude.json");
    expect(statSync(authFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(notifyLog, "utf8")).toContain(secretUrl);

    // Status output also never leaks the sign-in URL.
    const st = await runResume(c, ["status", "--state", c.state, "--json"]);
    expect(st.out).not.toContain(secretUrl);
    expect(JSON.parse(st.out).pending_auth[0].hasSignInUrl).toBe(true);

    // Second drain while still 401 does NOT double-notify.
    c.clock += 60;
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--auth-notify",
      notifyScript,
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(d2.out).auth_notified).toEqual([]);

    // User finishes sign-in -> Claude endpoint succeeds on fresh read -> thread resumes automatically!
    c.clock += 70;
    c.claudeResponse = null;
    const d3 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--auth-notify",
      notifyScript,
      "--no-scan-t3",
      "--json",
    ]);
    const r3 = JSON.parse(d3.out);
    expect(r3.sent).toEqual([{ threadId: "thread-auth", provider: "claude", category: "oauth_expired" }]);
    expect(existsSync(authFile)).toBe(false);
  });

  test("scans T3 read-only SQLite for failed Antigravity and Codex runs and skips cyberPolicy", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    const db = createT3Db(t3Home);

    // 1. Historical failed run before first scan watermark -> ignored.
    db.query(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('t-old', 'p1', 'Old', 'antigravity', 'full-access', 'default', ?1, ?1, '{}')`,
    ).run(isoUtc(NOW - 7200));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
       VALUES ('run-old', 't-old', 1, 'antigravity', 'failed', ?1, ?2, '{}')`,
    ).run(isoUtc(NOW - 7200), isoUtc(NOW - 3600));

    // First drain initializes watermark to NOW without waking t-old.
    const init = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--json",
    ]);
    expect(JSON.parse(init.out).scanned).toBe(0);

    // 2. New Antigravity failure + new Codex transport error + new Codex cyberPolicy (non-retryable).
    c.clock += 10;
    const failTime = isoUtc(c.clock);
    for (const [tid, prov, rid, failure] of [
      [
        "t-ag",
        "antigravity",
        "run-ag-1",
        {
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
        },
      ],
      [
        "t-codex-net",
        "codex",
        "run-cx-1",
        {
          class: "transport_error",
          message: "Connection failed: error sending request",
          code: "responseStreamDisconnected",
        },
      ],
      [
        "t-codex-cyber",
        "codex",
        "run-cx-2",
        {
          class: "provider_error",
          message: "This content was flagged for possible cybersecurity risk.",
          code: "cyberPolicy",
        },
      ],
    ] as const) {
      db.query(
        `INSERT INTO orchestration_v2_projection_threads
         (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
         VALUES (?1, 'p1', ?1, ?2, 'full-access', 'default', ?3, ?3, '{}')`,
      ).run(tid, prov, failTime);
      db.query(
        `INSERT INTO orchestration_v2_projection_runs
         (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
         VALUES (?1, ?2, 1, ?3, 'failed', ?4, ?4, '{}')`,
      ).run(rid, tid, prov, failTime);
      db.query(
        `INSERT INTO orchestration_v2_projection_turn_items
         (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
         VALUES (?1, ?2, ?3, 1, 'error', 'failed', ?4, ?5)`,
      ).run(`ti-${rid}`, tid, rid, failTime, JSON.stringify({ type: "error", failure }));
    }
    db.close();

    // Advance past 30s network backoff and drain.
    c.clock += 40;
    const d = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--stagger",
      "0",
      "--json",
    ]);
    const res = JSON.parse(d.out);
    expect(res.scanned).toBe(2);
    expect(res.sent.map((s: { threadId: string }) => s.threadId).sort()).toEqual(["t-ag", "t-codex-net"]);
    expect(res.remaining).toBe(0);
  });

  test("network send failures retry with exponential backoff and cap at maxAttempts", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log, { failSend: true });
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "thread-flaky",
      "--provider",
      "antigravity",
      "--error",
      "server_error",
      "--max-attempts",
      "2",
    ]);

    // Attempt 1 fails -> backoff 30s
    c.clock += 35;
    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(d1.out).deferred[0].reason).toBe("send_failed_backoff");
    expect(JSON.parse(d1.out).remaining).toBe(1);

    // Attempt 2 fails -> exhausted and removed from queue
    c.clock += 35;
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(d2.out).exhausted).toHaveLength(1);
    expect(JSON.parse(d2.out).remaining).toBe(0);
  });

  test("resolves T3 thread ID from statev2.sqlite by session_id when T3CODE_THREAD_ID is unset", async () => {
    const t3Home = join(c.dir, "t3home");
    const db = createT3Db(t3Home);
    db.query(
      `INSERT INTO orchestration_v2_projection_run_attempts
       (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
       VALUES ('a1', 'thread-from-db', 'r1', 1, 'n1', 'claudeAgent', 'pt1', 'failed', ?1)`,
    ).run(JSON.stringify({ nativeThreadId: "native-sess-42" }));
    db.close();

    const enq = await runResume(c, ["enqueue", "--state", c.state, "--t3-home", t3Home, "--json"], {
      stdin: JSON.stringify({
        hook_event_name: "StopFailure",
        session_id: "native-sess-42",
        error: "rate_limit",
        error_details: "resets 5pm (UTC)",
      }),
      env: { T3CODE_THREAD_ID: undefined },
    });
    expect(enq.status).toBe(0);
    const parsed = JSON.parse(enq.out);
    expect(parsed.action).toBe("enqueued");
    expect(parsed.entry.threadId).toBe("thread-from-db");
  });

  test("enforces global --max-per-drain and --stagger across mixed providers", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    for (const [tid, prov] of [
      ["t-c", "claude"],
      ["t-x", "codex"],
      ["t-a", "antigravity"],
    ] as const) {
      await runResume(c, [
        "enqueue",
        "--no-stdin",
        "--state",
        c.state,
        "--t3-home",
        t3Home,
        "--thread",
        tid,
        "--provider",
        prov,
        "--error",
        "server_error",
      ]);
    }

    c.clock += 40;
    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--max-per-drain",
      "2",
      "--stagger",
      "25",
      "--no-scan-t3",
      "--skip-pace-check",
      "--json",
    ]);
    const r1 = JSON.parse(d1.out);
    expect(r1.sent).toHaveLength(2);
    expect(r1.remaining).toBe(1);
    expect(d1.sleeps).toEqual([25]);
  });

  test("claim lock prevents a second drain from sending an in-flight entry, and --dry-run previews scans", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    const db = createT3Db(t3Home);

    db.query(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('t-dry', 'p1', 'Dry', 'antigravity', 'full-access', 'default', ?1, ?1, '{}')`,
    ).run(isoUtc(NOW - 100));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
       VALUES ('run-dry', 't-dry', 1, 'antigravity', 'failed', ?1, ?2, '{}')`,
    ).run(isoUtc(NOW - 100), isoUtc(NOW - 60));
    db.query(
      `INSERT INTO orchestration_v2_projection_turn_items
       (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
       VALUES ('ti-dry', 't-dry', 'run-dry', 1, 'error', 'failed', ?1, ?2)`,
    ).run(
      isoUtc(NOW - 60),
      JSON.stringify({
        type: "error",
        failure: {
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
        },
      }),
    );
    db.close();

    const dry = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--scan-since",
      "1h",
      "--dry-run",
      "--json",
    ]);
    const dryJson = JSON.parse(dry.out);
    expect(dryJson.scanned).toBe(1);
    expect(dryJson.sent).toEqual([{ threadId: "t-dry", provider: "antigravity", category: "network" }]);
    expect(existsSync(t3Log)).toBe(false);

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-claimed",
      "--provider",
      "antigravity",
      "--error",
      "server_error",
    ]);
    c.clock += 40;
    const qFile = join(c.state, "resume-queue.json");
    const q = JSON.parse(readFileSync(qFile, "utf8")) as Record<string, unknown>[];
    if (q[0]) {
      q[0].sendingAt = c.clock;
    }
    writeFileSync(qFile, JSON.stringify(q));
    const claimedRes = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(claimedRes.out).sent).toEqual([]);
    expect(JSON.parse(claimedRes.out).deferred[0].reason).toBe("already_claimed");
  });

  test("preserves mid-send enqueue (CR-1) and reclaims stale claims (CR-3)", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });
    // Enqueue during a send (CR-1) is preserved instead of deleted when send finishes.
    const t3MidLog = join(c.dir, "t3-mid.log");
    const t3Mid = join(c.dir, "t3-mid");
    const qFilePath = join(c.state, "resume-queue.json");
    writeFileSync(
      t3Mid,
      `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(t3MidLog)}, JSON.stringify(args) + "\\n");
if (args[1] === "show") {
  process.stdout.write(JSON.stringify({ thread: { threadId: args[args.length - 1], status: "failed", archived: false }, messages: [] }) + "\\n");
  process.exit(0);
}
if (args[1] === "send") {
  // Simulate a new StopFailure arriving mid-send (higher failedAt on the same entry id).
  const q = JSON.parse(readFileSync(${JSON.stringify(qFilePath)}, "utf8"));
  if (q[0]) { q[0].failedAt += 5; }
  writeFileSync(${JSON.stringify(qFilePath)}, JSON.stringify(q));
  process.exit(0);
}
`,
    );
    chmodSync(t3Mid, 0o755);

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-mid",
      "--provider",
      "antigravity",
      "--error",
      "server_error",
    ]);
    c.clock += 40;
    const midRes = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Mid,
      "--no-scan-t3",
      "--json",
    ]);
    // Send succeeded, yet entry stays in queue because failedAt advanced mid-send!
    expect(JSON.parse(midRes.out).sent).toHaveLength(1);
    expect(JSON.parse(midRes.out).remaining).toBe(1);
    const remainingQ = JSON.parse(readFileSync(qFilePath, "utf8")) as { sendingAt: number | null }[];
    expect(remainingQ[0]?.sendingAt).toBeNull();
    await runResume(c, ["clear", "--all", "--state", c.state]);

    // Stale claim (> 300s) IS reclaimed and sent (CR-3).
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-stale-claim",
      "--provider",
      "antigravity",
      "--error",
      "server_error",
    ]);
    c.clock += 40;
    const qStale = JSON.parse(readFileSync(qFilePath, "utf8")) as Record<string, unknown>[];
    if (qStale[0]) {
      qStale[0].sendingAt = c.clock - 310;
    }
    writeFileSync(qFilePath, JSON.stringify(qStale));
    const reclaimed = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(JSON.parse(reclaimed.out).sent).toEqual([
      { threadId: "t-stale-claim", provider: "antigravity", category: "network" },
    ]);
  });

  test("failed claude update defers during cooldown (never resumes without update), stderr URLs are redacted, and missing --t3-cli exits 2", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    // Missing --t3-cli is a clean usage error (CR-5).
    const badCli = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      join(c.dir, "no-such-t3"),
      "--no-scan-t3",
    ]);
    expect(badCli.status).toBe(2);
    expect(badCli.err).toContain("executable not found");

    // Failed claude update sets lastUpdateOk=false; 61s later drain defers (claude_update_cooldown) instead of sending! (CR-2)
    const updateCount = join(c.dir, "update-fail.log");
    const fakeClaude = join(c.dir, "bin", "claude");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log("2.1.336 (Claude Code)"); process.exit(0); }
appendFileSync(${JSON.stringify(updateCount)}, "fail\\n");
process.stderr.write("update failed: see https://auth.example.com/secret?code=LEAK\\n");
process.exit(1);
`,
    );
    chmodSync(fakeClaude, 0o755);

    const t3Cli = makeStubT3(c.dir, t3Log);
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-ver-cd",
      "--provider",
      "claude",
      "--error",
      "invalid_request",
      "--details",
      "version_too_old: run claude update",
    ]);
    const f1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--json",
    ]);
    expect(JSON.parse(f1.out).deferred[0].reason).toBe("claude_update_failed");
    // 61s later (past 60s backoff, inside 300s update cooldown): MUST defer with claude_update_cooldown, NOT send!
    c.clock += 61;
    const f2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--json",
    ]);
    const r2 = JSON.parse(f2.out);
    expect(r2.sent).toEqual([]);
    expect(r2.deferred[0].reason).toBe("claude_update_cooldown");

    // Exhausted send failure printing a secret URL on stderr MUST redact it in JSON and history (CR-4).
    const leakUrl = "https://auth.example.com/oauth/authorize?code=SECRET";
    const t3Leak = join(c.dir, "t3-leak");
    writeFileSync(
      t3Leak,
      `#!${process.execPath}
if (process.argv[3] === "show") {
  process.stdout.write(JSON.stringify({ thread: { threadId: process.argv[process.argv.length - 1], status: "failed", archived: false }, messages: [] }) + "\\n");
  process.exit(0);
}
process.stderr.write("send failed: ${leakUrl}\\n");
process.exit(1);
`,
    );
    chmodSync(t3Leak, 0o755);
    await runResume(c, ["clear", "--all", "--state", c.state]);
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-leak",
      "--provider",
      "antigravity",
      "--error",
      "server_error",
      "--max-attempts",
      "1",
    ]);
    c.clock += 40;
    const leakRes = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Leak,
      "--no-scan-t3",
      "--json",
    ]);
    expect(leakRes.out).not.toContain(leakUrl);
    expect(leakRes.out).toContain("<redacted-url>");
    const hist = readFileSync(join(c.state, "resume-history.jsonl"), "utf8");
    expect(hist).not.toContain(leakUrl);
  });

  test("covers RateLimited pace, thread_already_resumed, past ISO fallback, and persisted update cooldown (CR-7, CR-11)", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    const db = createT3Db(t3Home);

    // Past ISO timestamp in text does not beat a later "try again in 5m" (CR-11).
    const t0 = Date.UTC(2026, 11, 5, 12, 0, 0) / 1000;
    expect(parseResetTime("[2026-12-05T11:55:00Z] HTTP 429; try again in 5m", t0, "UTC")).toEqual({
      resetAt: t0 + 300,
      kind: "duration",
    });

    // thread_already_resumed: newer completed run exists in SQLite -> skipped!
    db.query(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('t-resumed', 'p1', 'R', 'claudeAgent', 'full-access', 'default', ?1, ?1, '{}')`,
    ).run(isoUtc(NOW - 300));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
       VALUES ('run-1', 't-resumed', 1, 'claudeAgent', 'failed', ?1, ?2, '{}')`,
    ).run(isoUtc(NOW - 100), isoUtc(NOW - 50));
    db.query(
      `INSERT INTO orchestration_v2_projection_runs
       (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
       VALUES ('run-2', 't-resumed', 2, 'claudeAgent', 'completed', ?1, ?2, '{}')`,
    ).run(isoUtc(NOW - 10), isoUtc(NOW - 5));
    db.close();

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-resumed",
      "--provider",
      "claude",
      "--error",
      "server_error",
      "--run-id",
      "run-1",
    ]);
    c.clock += 40;
    const resumedSkip = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--json",
    ]);
    expect(JSON.parse(resumedSkip.out).skipped).toEqual([
      { threadId: "t-resumed", reason: "thread_already_resumed" },
    ]);

    // Usage endpoint returning 429 defers Claude thread as provider_at_limit.
    c.claudeResponse = () => new Response("", { status: 429, headers: { "retry-after": "180" } });
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-rl429",
      "--provider",
      "claude",
      "--error",
      "server_error",
    ]);
    c.clock += 40;
    const rl = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(rl.out).sent).toEqual([]);
    expect(JSON.parse(rl.out).deferred[0].reason).toBe("provider_at_limit");
    c.claudeResponse = null;

    // Successful claude update persists lastUpdateAt so a second client_version thread within 300s doesn't re-run it.
    const updLog = join(c.dir, "upd-ok.log");
    const fakeClaude = join(c.dir, "bin", "claude");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log("2.1.336 (Claude Code)"); process.exit(0); }
appendFileSync(${JSON.stringify(updLog)}, "ok\\n");
process.exit(0);
`,
    );
    chmodSync(fakeClaude, 0o755);
    await runResume(c, ["clear", "--all", "--state", c.state]);
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-v1",
      "--provider",
      "claude",
      "--error",
      "invalid_request",
      "--details",
      "version_too_old: run claude update",
    ]);
    await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--stagger",
      "0",
    ]);
    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-v2",
      "--provider",
      "claude",
      "--error",
      "invalid_request",
      "--details",
      "version_too_old: run claude update",
    ]);
    const second = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(JSON.parse(second.out).sent).toHaveLength(1);
    expect(JSON.parse(second.out).updated).toBe(false);
    expect(readFileSync(updLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("CLI fallback skips starting threads, failed claude update sets cooldown, and clear removes pending-auth", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log, {
      showJson: {
        "t-starting": {
          thread: { threadId: "t-starting", status: "starting", archived: false },
          messages: [],
        },
      },
    });
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-starting",
      "--provider",
      "antigravity",
      "--error",
      "server_error",
    ]);
    c.clock += 40;
    const skipRes = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    expect(JSON.parse(skipRes.out).skipped).toEqual([{ threadId: "t-starting", reason: "thread_running" }]);

    const updateCount = join(c.dir, "update-count.log");
    const fakeClaude = join(c.dir, "bin", "claude");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log("2.1.336 (Claude Code)"); process.exit(0); }
appendFileSync(${JSON.stringify(updateCount)}, "fail\\n");
process.stderr.write("update network error\\n");
process.exit(1);
`,
    );
    chmodSync(fakeClaude, 0o755);

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-ver-fail",
      "--provider",
      "claude",
      "--error",
      "invalid_request",
      "--details",
      "version_too_old: run claude update",
    ]);
    const updFail = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--json",
    ]);
    expect(JSON.parse(updFail.out).deferred[0].reason).toBe("claude_update_failed");
    expect(readFileSync(updateCount, "utf8").trim().split("\n")).toHaveLength(1);

    await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "t-auth-clear",
      "--provider",
      "antigravity",
      "--error",
      "authentication_failed",
    ]);
    await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--json",
    ]);
    const agAuthFile = join(c.state, "pending-auth", "antigravity.json");
    expect(existsSync(agAuthFile)).toBe(true);

    const clr = await runResume(c, ["clear", "--all", "--state", c.state, "--json"]);
    expect(clr.status).toBe(0);
    expect(existsSync(agAuthFile)).toBe(false);
  });

  test("repeated authentication_failed while usage endpoint answers normally caps attempts and notifies once (Round 3 CR-1)", async () => {
    const t3Log = join(c.dir, "t3.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const t3Home = join(c.dir, "t3home");
    mkdirSync(t3Home, { recursive: true });

    const notifyCount = join(c.dir, "notify-count.log");
    const notifyCmd = join(c.dir, "bin", "notify-once");
    writeFileSync(
      notifyCmd,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(notifyCount)}, "notified\\n");
`,
    );
    chmodSync(notifyCmd, 0o755);

    // Claude usage endpoint answers normally (e.g. account_on_hold / hub pool), yet turn keeps failing auth.
    let totalSent = 0;
    let totalNotified = 0;
    let sawExhausted = false;
    for (let cycle = 0; cycle < 4; cycle++) {
      const enq = await runResume(c, [
        "enqueue",
        "--no-stdin",
        "--state",
        c.state,
        "--t3-home",
        t3Home,
        "--thread",
        "t-auth-loop",
        "--provider",
        "claude",
        "--error",
        "authentication_failed",
        "--max-attempts",
        "2",
        "--json",
      ]);
      const enqJson = JSON.parse(enq.out);
      if (enqJson.action === "exhausted") {
        sawExhausted = true;
        break;
      }
      const d1 = await runResume(c, [
        "drain",
        "--state",
        c.state,
        "--t3-home",
        t3Home,
        "--t3-cli",
        t3Cli,
        "--auth-notify",
        notifyCmd,
        "--no-scan-t3",
        "--stagger",
        "0",
        "--json",
      ]);
      totalNotified += JSON.parse(d1.out).auth_notified.length;
      c.clock += 310;
      const d2 = await runResume(c, [
        "drain",
        "--state",
        c.state,
        "--t3-home",
        t3Home,
        "--t3-cli",
        t3Cli,
        "--auth-notify",
        notifyCmd,
        "--no-scan-t3",
        "--stagger",
        "0",
        "--json",
      ]);
      totalSent += JSON.parse(d2.out).sent.length;
      c.clock += 10;
    }
    expect(sawExhausted).toBe(true);
    expect(totalSent).toBe(2);
    expect(totalNotified).toBe(1);
    expect(readFileSync(notifyCount, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("defers T3 usage-limit runs already armed by T3 limitRecovery and skips settled threads", async () => {
    const t3Home = join(c.dir, "t3-defer");
    const db = createT3Db(t3Home);
    const t3Log = join(c.dir, "t3-defer.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const failIso = new Date((c.clock - 60) * 1000).toISOString();
    const resetIso = new Date((c.clock + 600) * 1000).toISOString();

    // Thread 1: usage_limit already armed by T3 UsageLimitRecoveryWorker -> must be skipped.
    db.run(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('thr-armed', 'p1', 'T1', 'claudeAgent', 'full-access', 'default', ?1, ?1, ?2)`,
      [
        failIso,
        JSON.stringify({ limitRecovery: { runId: "run-armed", resetAt: resetIso, autoResume: true } }),
      ],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-armed', 'thr-armed', 1, 'claudeAgent', NULL, 'failed', ?, ?, '{}')",
      [failIso, failIso],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-armed', 'thr-armed', 'run-armed', NULL, NULL, NULL, NULL, 1, 'error', 'completed', ?, ?)",
      [
        failIso,
        JSON.stringify({
          failure: {
            class: "usage_limit",
            code: "api_error_429",
            message: "Rate limit reached.",
            resetAt: resetIso,
          },
        }),
      ],
    );

    // Thread 2: explicitly settled thread -> must be skipped.
    db.run(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('thr-settled', 'p1', 'T2', 'antigravity', 'full-access', 'default', ?1, ?1, ?2)`,
      [failIso, JSON.stringify({ settledOverride: "settled" })],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-settled', 'thr-settled', 1, 'antigravity', NULL, 'failed', ?, ?, '{}')",
      [failIso, failIso],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-settled', 'thr-settled', 'run-settled', NULL, NULL, NULL, NULL, 1, 'error', 'completed', ?, ?)",
      [
        failIso,
        JSON.stringify({
          failure: {
            class: "provider_error",
            code: null,
            message: "Antigravity stopped this turn because of an error.",
            resetAt: null,
          },
        }),
      ],
    );

    // Thread 3: non-limit Antigravity provider_error (unarmed by T3) -> must be scanned and resumed.
    db.run(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('thr-err', 'p1', 'T3', 'antigravity', 'full-access', 'default', ?1, ?1, '{}')`,
      [failIso],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-err', 'thr-err', 1, 'antigravity', NULL, 'failed', ?, ?, '{}')",
      [failIso, failIso],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-err', 'thr-err', 'run-err', NULL, NULL, NULL, NULL, 1, 'error', 'completed', ?, ?)",
      [
        failIso,
        JSON.stringify({
          failure: {
            class: "provider_error",
            code: null,
            message: "Antigravity stopped this turn because of an error.",
            resetAt: null,
          },
        }),
      ],
    );
    db.close();

    const d = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--scan-since",
      "5m",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(d.status).toBe(0);
    const out = JSON.parse(d.out);
    expect(out.scanned).toBe(1);
    expect(out.sent.map((x: { threadId: string }) => x.threadId)).toEqual(["thr-err"]);
    expect(out.skipped).toEqual([
      { threadId: "thr-armed", reason: "t3_limit_recovery_armed" },
      { threadId: "thr-settled", reason: "thread_settled" },
    ]);
    expect(out.remaining).toBe(0);

    // History records both armed and settled scan skips with consistent skipped-row shape.
    const histLines = readFileSync(join(c.state, "resume-history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const armedHist = histLines.find(
      (h) => h.threadId === "thr-armed" && h.reason === "t3_limit_recovery_armed",
    );
    const settledHist = histLines.find((h) => h.threadId === "thr-settled" && h.reason === "thread_settled");
    expect(armedHist?.action).toBe("skipped");
    expect(armedHist?.category).toBe("rate_limit");
    expect(settledHist?.action).toBe("skipped");
    expect(settledHist?.category).toBe("network");

    // Queued path: armed check works without --run-id (matches latest failed run), and settled threads skip too.
    for (const [tid, err] of [
      ["thr-armed", "rate_limit"],
      ["thr-settled", "server_error"],
    ] as const) {
      const enq = await runResume(c, [
        "enqueue",
        "--no-stdin",
        "--state",
        c.state,
        "--t3-home",
        t3Home,
        "--thread",
        tid,
        "--provider",
        "claude",
        "--error",
        err,
        "--reset-at",
        String(c.clock - 10),
        "--json",
      ]);
      expect(enq.status).toBe(0);
    }
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(d2.status).toBe(0);
    const out2 = JSON.parse(d2.out);
    expect(out2.sent).toEqual([]);
    expect(out2.skipped).toEqual([
      { threadId: "thr-armed", reason: "t3_limit_recovery_armed" },
      { threadId: "thr-settled", reason: "thread_settled" },
    ]);

    // Round 3 CR-1: a stale queued entry with an older runId is still skipped when T3 has armed the thread's latest failed run.
    const enqOlder = await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--thread",
      "thr-armed",
      "--provider",
      "claude",
      "--error",
      "rate_limit",
      "--run-id",
      "run-older-before-rearm",
      "--reset-at",
      String(c.clock - 10),
      "--json",
    ]);
    expect(enqOlder.status).toBe(0);
    const dOlder = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--no-scan-t3",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(dOlder.status).toBe(0);
    expect(JSON.parse(dOlder.out).sent).toEqual([]);
    expect(JSON.parse(dOlder.out).skipped).toEqual([
      { threadId: "thr-armed", reason: "t3_limit_recovery_armed" },
    ]);
  });

  test("skips a queued usage-limit run once T3 arms limitRecovery before send, and tolerates schemas without thread payload_json", async () => {
    const t3Home = join(c.dir, "t3-arm-later");
    const db = createT3Db(t3Home);
    const t3Log = join(c.dir, "t3-arm-later.log");
    const t3Cli = makeStubT3(c.dir, t3Log);
    const failIso = new Date((c.clock - 5) * 1000).toISOString();
    const resetIso = new Date((c.clock + 600) * 1000).toISOString();

    db.run(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('thr-late-arm', 'p1', 'TL', 'claudeAgent', 'full-access', 'default', ?1, ?1, '{}')`,
      [failIso],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-late-arm', 'thr-late-arm', 1, 'claudeAgent', NULL, 'failed', ?, ?, '{}')",
      [failIso, failIso],
    );
    db.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-late-arm', 'thr-late-arm', 'run-late-arm', NULL, NULL, NULL, NULL, 1, 'error', 'completed', ?, ?)",
      [
        failIso,
        JSON.stringify({
          failure: {
            class: "usage_limit",
            code: "api_error_429",
            message: "Rate limit reached.",
            resetAt: resetIso,
          },
        }),
      ],
    );

    // Tick 1 (before T3 arms): queued and deferred until resetAt (never sent early).
    const d1 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--scan-since",
      "5m",
      "--skip-pace-check",
      "--json",
    ]);
    expect(d1.status).toBe(0);
    const out1 = JSON.parse(d1.out);
    expect(out1.scanned).toBe(1);
    expect(out1.sent).toEqual([]);
    expect(out1.remaining).toBe(1);

    // T3 arms limitRecovery; when resetAt arrives, drain skips without sending a duplicate.
    db.run(
      "UPDATE orchestration_v2_projection_threads SET payload_json = ? WHERE thread_id = 'thr-late-arm'",
      [JSON.stringify({ limitRecovery: { runId: "run-late-arm", resetAt: resetIso, autoResume: true } })],
    );
    db.close();
    c.clock += 610;
    const d2 = await runResume(c, [
      "drain",
      "--state",
      c.state,
      "--t3-home",
      t3Home,
      "--t3-cli",
      t3Cli,
      "--skip-pace-check",
      "--json",
    ]);
    expect(d2.status).toBe(0);
    const out2 = JSON.parse(d2.out);
    expect(out2.sent).toEqual([]);
    expect(out2.skipped).toEqual([{ threadId: "thr-late-arm", reason: "t3_limit_recovery_armed" }]);
    expect(out2.remaining).toBe(0);
    const lateHist = readFileSync(join(c.state, "resume-history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(
      lateHist.some(
        (h) =>
          h.threadId === "thr-late-arm" && h.action === "skipped" && h.reason === "t3_limit_recovery_armed",
      ),
    ).toBe(true);

    // Negative arm conditions: autoResume:false and stale runId must NOT suppress resumes.
    const negHome = join(c.dir, "t3-neg-arm");
    const negDb = createT3Db(negHome);
    const negFailIso = new Date((c.clock - 60) * 1000).toISOString();
    const negResetIso = new Date((c.clock - 10) * 1000).toISOString();
    negDb.run(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('thr-auto-false', 'p1', 'AF', 'claudeAgent', 'full-access', 'default', ?1, ?1, ?2)`,
      [
        negFailIso,
        JSON.stringify({ limitRecovery: { runId: "run-af", resetAt: negResetIso, autoResume: false } }),
      ],
    );
    negDb.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-af', 'thr-auto-false', 1, 'claudeAgent', NULL, 'failed', ?, ?, '{}')",
      [negFailIso, negFailIso],
    );
    negDb.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-af', 'thr-auto-false', 'run-af', NULL, NULL, NULL, NULL, 1, 'error', 'completed', ?, ?)",
      [
        negFailIso,
        JSON.stringify({
          failure: {
            class: "usage_limit",
            code: "api_error_429",
            message: "Rate limit reached.",
            resetAt: negResetIso,
          },
        }),
      ],
    );
    negDb.run(
      `INSERT INTO orchestration_v2_projection_threads
       (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
       VALUES ('thr-stale-run', 'p1', 'SR', 'claudeAgent', 'full-access', 'default', ?1, ?1, ?2)`,
      [
        negFailIso,
        JSON.stringify({ limitRecovery: { runId: "run-old-1", resetAt: negResetIso, autoResume: true } }),
      ],
    );
    negDb.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-new-2', 'thr-stale-run', 2, 'claudeAgent', NULL, 'failed', ?, ?, '{}')",
      [negFailIso, negFailIso],
    );
    negDb.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-sr', 'thr-stale-run', 'run-new-2', NULL, NULL, NULL, NULL, 1, 'error', 'completed', ?, ?)",
      [
        negFailIso,
        JSON.stringify({
          failure: {
            class: "usage_limit",
            code: "api_error_429",
            message: "Rate limit reached.",
            resetAt: negResetIso,
          },
        }),
      ],
    );
    negDb.close();
    const negState = join(c.dir, "state-neg");
    const dNeg = await runResume(c, [
      "drain",
      "--state",
      negState,
      "--t3-home",
      negHome,
      "--t3-cli",
      t3Cli,
      "--scan-since",
      "5m",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--max-per-drain",
      "5",
      "--json",
    ]);
    expect(dNeg.status).toBe(0);
    expect(
      JSON.parse(dNeg.out)
        .sent.map((x: { threadId: string }) => x.threadId)
        .sort(),
    ).toEqual(["thr-auto-false", "thr-stale-run"]);

    // CLI fallback (`t3 thread show --json`) honors `thread.settled: true` when SQLite is absent.
    const cliOnlyHome = join(c.dir, "t3-cli-only");
    const cliSettledLog = join(c.dir, "t3-cli-settled.log");
    const cliSettledT3 = makeStubT3(c.dir, cliSettledLog, {
      showJson: {
        "thr-cli-settled": {
          thread: { id: "thr-cli-settled", status: "failed", archived: false, settled: true },
          messages: [],
        },
      },
    });
    const cliState = join(c.dir, "state-cli-settled");
    const enqCli = await runResume(c, [
      "enqueue",
      "--no-stdin",
      "--state",
      cliState,
      "--t3-home",
      cliOnlyHome,
      "--thread",
      "thr-cli-settled",
      "--provider",
      "claude",
      "--error",
      "rate_limit",
      "--reset-at",
      String(c.clock - 10),
      "--json",
    ]);
    expect(enqCli.status).toBe(0);
    const dCli = await runResume(c, [
      "drain",
      "--state",
      cliState,
      "--t3-home",
      cliOnlyHome,
      "--t3-cli",
      cliSettledT3,
      "--no-scan-t3",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(dCli.status).toBe(0);
    expect(JSON.parse(dCli.out).sent).toEqual([]);
    expect(JSON.parse(dCli.out).skipped).toEqual([{ threadId: "thr-cli-settled", reason: "thread_settled" }]);

    // Minimal schema without payload_json column on orchestration_v2_projection_threads still scans cleanly.
    const minHome = join(c.dir, "t3-min-schema");
    mkdirSync(join(minHome, "userdata"), { recursive: true });
    const minDb = new Database(join(minHome, "userdata", "statev2.sqlite"));
    minDb.exec(`
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        archived_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
    const minFailIso = new Date((c.clock - 30) * 1000).toISOString();
    minDb.run("INSERT INTO orchestration_v2_projection_threads VALUES ('thr-min', NULL, NULL)");
    minDb.run(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('run-min', 'thr-min', 1, 'antigravity', 'failed', ?, ?)",
      [minFailIso, minFailIso],
    );
    minDb.run(
      "INSERT INTO orchestration_v2_projection_turn_items VALUES ('ti-min', 'thr-min', 'run-min', 'error', ?)",
      [
        JSON.stringify({
          failure: { class: "provider_error", message: "Antigravity stopped this turn because of an error." },
        }),
      ],
    );
    minDb.close();
    const minState = join(c.dir, "state-min");
    const dMin = await runResume(c, [
      "drain",
      "--state",
      minState,
      "--t3-home",
      minHome,
      "--t3-cli",
      t3Cli,
      "--scan-since",
      "5m",
      "--skip-pace-check",
      "--stagger",
      "0",
      "--json",
    ]);
    expect(dMin.status).toBe(0);
    expect(JSON.parse(dMin.out).sent.map((x: { threadId: string }) => x.threadId)).toEqual(["thr-min"]);
  });

  test("classifies real provider, version, stream, OOM, and account-verification errors accurately", () => {
    expect(
      classifyFailure({
        failureClass: "provider_error",
        code: "api_error_400",
        details:
          "API Error: 400 Claude Code 2.1.280 does not support this model; version 2.1.290 or newer is required.",
      }),
    ).toBe("client_version");
    // Cross-sentence version mentions must not misclassify auth or non-retryable errors as client_version.
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: null,
        details: "Claude Code version 2.1.290. Login required.",
      }),
    ).toBe("oauth_expired");
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: null,
        details: "Prompt is too long for model version 3.5. A shorter prompt is required.",
      }),
    ).toBe("non_retryable");
    // Use failureClass "unknown" to pin the new NETWORK_RE patterns themselves.
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: null,
        details: "The provider event stream closed unexpectedly. Retry the turn.",
      }),
    ).toBe("network");
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: null,
        details: "Antigravity sent nothing for 1 minute, so the turn stopped.",
      }),
    ).toBe("network");
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: null,
        details: "The provider process exited with code 0.",
      }),
    ).toBe("network");
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: null,
        details: "Claude timed out while starting up.",
      }),
    ).toBe("network");
    expect(
      classifyFailure({
        failureClass: "unknown",
        code: "oom_kill",
        details: "Killed: out of memory.",
      }),
    ).toBe("network");
    expect(
      classifyFailure({
        failureClass: "permission_error",
        code: "VALIDATION_REQUIRED",
        details: "Verify your Google account, then retry this turn.",
      }),
    ).toBe("oauth_expired");
    expect(
      classifyFailure({
        failureClass: "provider_error",
        code: "PERMISSION_DENIED",
        details: "Verify your account to continue.",
      }),
    ).toBe("oauth_expired");
  });

  test("argument validation, usage errors, and existing help parity", async () => {
    const [out] = await c.runPace("--help");
    expect(out).not.toContain("resume");
    const [, err] = await c.runAs("claude-pace", "resume");
    expect(err).toContain("unrecognized arguments: resume");
    expect(c.status).toBe(2);

    const bare = await runResume(c, []);
    expect(bare.status).toBe(2);
    expect(bare.out).toBe("");
    expect(bare.err).toContain("usage: agent-pace resume");
    expect(bare.err).toContain("required: subcommand");

    const bogus = await runResume(c, ["status", "--bogus"]);
    expect(bogus.status).toBe(2);
    expect(bogus.err).toContain("unrecognized arguments: --bogus");

    const badBool = await runResume(c, ["status", "--json=1"]);
    expect(badBool.status).toBe(2);
    expect(badBool.err).toContain("ignored explicit argument");

    const badReset = await runResume(c, ["enqueue", "--no-stdin", "--reset-at", "not-a-time"]);
    expect(badReset.status).toBe(2);
    expect(badReset.err).toContain("invalid reset time");

    const enqHelp = await runResume(c, ["enqueue", "--help"]);
    expect(enqHelp.status).toBe(0);
    expect(enqHelp.out).toContain("--max-attempts");
  });
});
