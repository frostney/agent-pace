// A CLIProxyAPI auth hub: `agent-pace hub serve` against a fake management API, and clients
// whose Claude Code or Codex goes through the hub reading the pool from it. Nothing here
// touches the network: the management API, the hub's tailnet address and the providers are
// all answered in the test.

import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { hoursToEmpty } from "../src/assess.ts";
import {
  claudeBanked,
  claudeModels,
  claudeResetGrant,
  claudeResetGroups,
  USAGE_URL as LOCAL_CLAUDE_USAGE_URL,
} from "../src/claude.ts";
import { main } from "../src/cli.ts";
import { CODEX_RESET_CREDITS_URL, CODEX_USAGE_URL } from "../src/codex.ts";
import type { Host } from "../src/host.ts";
import { HUB_CACHE_S, hubHandler, parseHubArgs, startHub } from "../src/hub-serve.ts";
import { parseJson } from "../src/python-json.ts";
import { Case, type Fields, iso, NOW } from "./harness.ts";

setDefaultTimeout(30_000);

const USAGE_URL = `${LOCAL_CLAUDE_USAGE_URL}&skip_spend=1`;
const HUB = "https://hub.test:8317";
const ACCESS_KEY = "sk-access-for-tests";
const MANAGEMENT_KEY = "management-for-tests";

/** The accounts CLIProxyAPI lists, in its order (by file name). */
const AUTH_FILES: Fields[] = [
  {
    id: "claude-alice@example.com.json",
    auth_index: "a1",
    name: "claude-alice@example.com.json",
    provider: "claude",
    label: "alice@example.com",
    email: "alice@example.com",
    disabled: false,
    unavailable: false,
    note: "work",
    weight: 3,
  },
  {
    id: "claude-bob@example.com.json",
    auth_index: "b2",
    name: "claude-bob@example.com.json",
    provider: "claude",
    email: "bob@example.com",
    disabled: false,
    unavailable: true,
  },
  {
    id: "claude-carol.json",
    auth_index: "c3",
    name: "claude-carol.json",
    provider: "claude",
    disabled: true,
  },
  { id: "claude-dave.json", auth_index: "d4", name: "claude-dave.json", provider: "claude", disabled: false },
  {
    id: "codex-erin.json",
    auth_index: "e5",
    name: "codex-erin.json",
    provider: "codex",
    disabled: false,
    id_token: { chatgpt_account_id: "acct-e", plan_type: "pro" },
  },
  {
    id: "codex-frank.json",
    auth_index: "f6",
    name: "codex-frank.json",
    provider: "codex",
    disabled: false,
    weight: 2,
    id_token: { chatgpt_account_id: "acct-f", plan_type: "promax" },
  },
  { id: "gemini.json", auth_index: "g7", name: "gemini.json", provider: "gemini-cli", disabled: false },
];

/** What each account's upstream answers: [status, body] by auth_index and URL. */
function upstreamAnswers(): Record<string, Record<string, [number, unknown]>> {
  return {
    a1: {
      [USAGE_URL]: [
        200,
        {
          five_hour: { utilization: 40, resets_at: iso(NOW + 7200) },
          seven_day: { utilization: 60, resets_at: iso(NOW + 3 * 86400) },
          // as Claude answered on 9 Dec 2026: the shared week, and Fable's own week beside it
          limits: [
            {
              kind: "weekly_all",
              group: "weekly",
              percent: 60,
              resets_at: iso(NOW + 3 * 86400),
              scope: null,
            },
            {
              kind: "weekly_scoped",
              group: "weekly",
              percent: 69,
              percent_precise: 68.3,
              resets_at: iso(NOW + 3 * 86400),
              scope: { model: { id: null, display_name: "Fable" }, surface: null },
            },
          ],
          cedar_ember: {
            eligible: true,
            grants: [
              {
                label: "One usage-limit reset",
                type: "full",
                resets_left: 1,
                ends_at: iso(NOW + 2 * 86400),
                clears: ["five_hour", "seven_day", "seven_day_overage_included"],
                paused: false,
              },
              {
                label: "Fable reset",
                type: "full",
                resets_left: 2,
                ends_at: iso(NOW + 90 * 86400),
                clears: ["seven_day_overage_included"],
                gives_back_weekly: true,
                paused: false,
              },
            ],
          },
        },
      ],
    },
    b2: {
      [USAGE_URL]: [
        200,
        {
          five_hour: { utilization: 100, resets_at: iso(NOW + 3600) },
          seven_day: { utilization: 80, resets_at: iso(NOW + 5 * 86400) },
        },
      ],
    },
    d4: { [USAGE_URL]: [401, { error: { message: "token sk-ant-should-never-show" } }] },
    e5: {
      [CODEX_USAGE_URL]: [
        200,
        {
          plan_type: "pro",
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: {
              used_percent: 30,
              limit_window_seconds: 18000,
              reset_after_seconds: 3600,
              reset_at: NOW + 3600,
            },
            secondary_window: {
              used_percent: 50,
              limit_window_seconds: 604800,
              reset_after_seconds: 2 * 86400,
              reset_at: NOW + 2 * 86400,
            },
          },
          rate_limit_reset_credits: { available_count: 1 },
        },
      ],
      [CODEX_RESET_CREDITS_URL]: [
        200,
        {
          available_count: 1,
          credits: [
            {
              id: "c1",
              reset_type: "codex_rate_limits",
              status: "available",
              granted_at: iso(NOW - 86400),
              expires_at: iso(NOW + 86400),
              title: "Full reset",
            },
            {
              id: "c0",
              reset_type: "codex_rate_limits",
              status: "redeemed",
              granted_at: iso(NOW - 9 * 86400),
              expires_at: iso(NOW - 86400),
              title: "Full reset",
            },
          ],
        },
      ],
    },
    f6: {
      [CODEX_USAGE_URL]: [
        200,
        {
          plan_type: "promax",
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: NOW + 4 * 3600 },
            secondary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: NOW + 6 * 86400 },
          },
          rate_limit_reset_credits: { available_count: 0 },
        },
      ],
    },
  };
}

/** A CLIProxyAPI management API on 127.0.0.1:8317, as fetch sees it, recording each call. */
class FakeCliproxy {
  files: Fields[] = AUTH_FILES.map((f) => ({ ...f }));
  answers = upstreamAnswers();
  listStatus = 200;
  onList: (() => Promise<Response>) | undefined;
  onRelay: ((body: Fields) => void | Promise<void>) | undefined;
  /** The Retry-After the upstream sends with a 429, as api-call reports it. */
  retryAfter: string | null = null;
  readonly calls: { path: string; authorization: string | null; body: Fields | null }[] = [];

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url);
    const authorization = new Headers(init.headers).get("authorization");
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as Fields) : null;
    this.calls.push({ path: parsed.pathname, authorization, body });
    if (parsed.host !== "127.0.0.1:8317") {
      throw new Error(`the service called ${parsed.host}`);
    }
    if (authorization !== `Bearer ${MANAGEMENT_KEY}`) {
      return new Response('{"error":"invalid management key"}', { status: 401 });
    }
    if (parsed.pathname === "/v0/management/auth-files" && (init.method ?? "GET") === "GET") {
      return (
        this.onList?.() ?? new Response(JSON.stringify({ files: this.files }), { status: this.listStatus })
      );
    }
    if (parsed.pathname === "/v0/management/api-call" && init.method === "POST" && body) {
      await this.onRelay?.(body);
      const [status, answer] = this.answers[String(body.auth_index)]?.[String(body.url)] ?? [404, {}];
      const header = status === 429 && this.retryAfter ? { "Retry-After": [this.retryAfter] } : {};
      return new Response(JSON.stringify({ status_code: status, header, body: JSON.stringify(answer) }));
    }
    return new Response("{}", { status: 404 });
  };

  upstreamCalls(): Fields[] {
    return this.calls.flatMap((c) => (c.body ? [c.body] : []));
  }
}

let c: Case;
let cliproxy: FakeCliproxy;
let mono: number;
let serviceErr: string;

/** The hub's key files: one key in each. */
function writeKeys(dir: string): string {
  const keys = join(dir, "hub-keys");
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(keys, "access-key"), `${ACCESS_KEY}\n`);
  writeFileSync(join(keys, "management-key"), `${MANAGEMENT_KEY}\n`);
  return keys;
}

/** The service's host: the case's machine with the fake management API and a clock we move. */
function serviceHost(): Host {
  return {
    ...c.host(),
    monotonic: () => mono,
    fetch: cliproxy.fetch,
    stderr: (text) => {
      serviceErr += text;
    },
  };
}

function service() {
  const keys = writeKeys(c.dir);
  const state = join(c.dir, "hub-state");
  mkdirSync(state, { recursive: true });
  const version = join(state, "claude-cli-version");
  writeFileSync(version, "2.1.999");
  utimesSync(version, c.clock, c.clock);
  return hubHandler({ port: 8318, keys, cliproxy: "http://127.0.0.1:8317", state }, serviceHost());
}

const get = (path: string, key: string | null = ACCESS_KEY, method = "GET") =>
  new Request(`http://127.0.0.1:8318${path}`, {
    method,
    headers: key === null ? {} : { Authorization: `Bearer ${key}` },
  });

function grantRequest(
  file: Fields = AUTH_FILES[0] as Fields,
  method = "GET",
  key = MANAGEMENT_KEY,
  value = "unused",
  kind: string | null = null,
): Request {
  const fields = ["id", "name", "email", "created_at", "modtime", "last_refresh"];
  const revision = createHash("sha256")
    .update(JSON.stringify(fields.map((field) => (typeof file[field] === "string" ? file[field] : null))))
    .digest("hex");
  const query = `auth_index=${file.auth_index}${kind === null ? "" : `&kind=${kind}`}`;
  return new Request(`http://127.0.0.1:8318/v1/claude/reset-grant?${query}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      "x-auth-revision": revision,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...(method === "DELETE" ? { "x-reset-reservation": value } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify({ grant: value }) } : {}),
  });
}

function grantUsage(id: string, endsAt = NOW + 3600, clears = ["five_hour"]): unknown {
  return {
    five_hour: { utilization: 100, resets_at: iso(NOW + 7200) },
    cedar_ember: {
      eligible: true,
      next_grant_id: id,
      grants: [{ id, resets_left: 1, usable_now: true, ends_at: iso(endsAt), clears }],
    },
  };
}

/** Sends the case's hub requests to the service, with the mount path stripped as tailscale serve does. */
function connect(): void {
  const handle = service();
  c.hubFetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (!path.startsWith("/agent-pace/")) {
      return new Response("", { status: 404 }); // CLIProxyAPI's own routes
    }
    return handle(new Request(`http://127.0.0.1:8318${path.slice("/agent-pace".length)}`, init));
  };
}

function claudeClient(env: Fields = { ANTHROPIC_BASE_URL: HUB, ANTHROPIC_AUTH_TOKEN: ACCESS_KEY }): void {
  mkdirSync(c.env.CLAUDE_CONFIG_DIR as string, { recursive: true });
  writeFileSync(
    join(c.env.CLAUDE_CONFIG_DIR as string, "settings.json"),
    JSON.stringify({ model: "opus", env }),
  );
}

function codexClient(url = `${HUB}/v1`, key = ACCESS_KEY): void {
  writeFileSync(
    join(c.env.CODEX_HOME as string, "config.toml"),
    [
      "# BEGIN cliproxy-hub:provider",
      'model_provider = "cliproxy"',
      "# END cliproxy-hub:provider",
      'model = "gpt-6.1-sol"',
      "",
      "# BEGIN cliproxy-hub:table",
      "[model_providers.cliproxy]",
      'name = "CLIProxyAPI"',
      `base_url = "${url}"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "supports_websockets = true",
      `experimental_bearer_token = "${key}"`,
      "# END cliproxy-hub:table",
      "",
    ].join("\n"),
  );
}

beforeEach(() => {
  c = new Case();
  c.currentDefaults = true;
  cliproxy = new FakeCliproxy();
  mono = 1000;
  serviceErr = "";
});

afterEach(() => {
  c.cleanup();
});

describe("HubService", () => {
  test("each Claude account's windows and banked resets, read with the account's own login", async () => {
    const response = await service()(get("/v1/usage/claude"));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      version: 1,
      provider: "claude",
      observed_at: NOW,
      accounts: [
        {
          label: "work",
          plan: null,
          weight: 3,
          cooling_down: false,
          cooling_until: null,
          cooling_reason: null,
          state: "ok",
          detail: null,
          read_at: NOW,
          windows: [
            { name: "5h", used: 40, resets_at: NOW + 7200, length_s: 18000 },
            { name: "7d", used: 60, resets_at: NOW + 3 * 86400, length_s: 604800 },
          ],
          limits: ["5h", "7d"],
          banked: {
            count: 1,
            credits: [{ expires_at: NOW + 2 * 86400, title: "One usage-limit reset", clears: ["5h", "7d"] }],
          },
          models: [
            {
              model: "Fable",
              window: { name: "7d", used: 69, resets_at: NOW + 3 * 86400, length_s: 604800 },
              banked: {
                count: 3,
                credits: [
                  {
                    expires_at: NOW + 2 * 86400,
                    title: "One usage-limit reset",
                    clears: ["5h", "7d", "Fable"],
                  },
                  { expires_at: NOW + 90 * 86400, title: "Fable reset", clears: ["Fable"] },
                  { expires_at: NOW + 90 * 86400, title: "Fable reset", clears: ["Fable"] },
                ],
              },
            },
          ],
          // by kind, as Claude Code's /limit-reset offers them; neither is usable now (no usable_now)
          reset_kinds: [
            {
              kind: "fable",
              count: 2,
              usable: false,
              expires_at: NOW + 90 * 86400,
              clears: ["Fable"],
              gives_back_weekly: true,
            },
            {
              kind: "full",
              count: 1,
              usable: false,
              expires_at: NOW + 2 * 86400,
              clears: ["5h", "7d", "Fable"],
              gives_back_weekly: false,
            },
          ],
        },
        {
          label: "claude 2",
          plan: null,
          weight: null,
          cooling_down: true,
          cooling_until: null,
          cooling_reason: null,
          state: "ok",
          detail: null,
          read_at: NOW,
          windows: [
            { name: "5h", used: 100, resets_at: NOW + 3600, length_s: 18000 },
            { name: "7d", used: 80, resets_at: NOW + 5 * 86400, length_s: 604800 },
          ],
          limits: ["5h", "7d"],
          banked: null,
          models: [],
          reset_kinds: null,
        },
        {
          label: "claude 3",
          plan: null,
          weight: null,
          cooling_down: false,
          cooling_until: null,
          cooling_reason: null,
          state: "disabled",
          detail: null,
          read_at: null,
          windows: [],
          limits: null,
          banked: null,
          models: null,
          reset_kinds: null,
        },
        {
          label: "claude 4",
          plan: null,
          weight: null,
          cooling_down: false,
          cooling_until: null,
          cooling_reason: null,
          state: "unreadable",
          detail: "HTTP 401",
          read_at: null,
          windows: [],
          limits: null,
          banked: null,
          models: null,
          reset_kinds: null,
        },
      ],
    });
    // one GET per enabled account, to the endpoint Claude Code's /usage reads, the token left to the hub
    expect(cliproxy.upstreamCalls()).toEqual(
      ["a1", "b2", "d4"].map((index) => ({
        auth_index: index,
        method: "GET",
        url: USAGE_URL,
        header: {
          Authorization: "Bearer $TOKEN$",
          "anthropic-beta": "oauth-2025-04-20",
          "User-Agent": "claude-cli/2.1.999 (external, cli)",
          "x-app": "cli",
        },
      })),
    );
  });

  test("pool, preview and confirmation share one Claude read without exposing the grant to pool clients", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("grant_selected")];
    expect((await handle(grantRequest(undefined, "GET", ACCESS_KEY))).status).toBe(401);
    expect((await handle(grantRequest(undefined, "DELETE", ACCESS_KEY))).status).toBe(401);
    const [pool, check] = await Promise.all([handle(get("/v1/usage/claude")), handle(grantRequest())]);
    expect(await pool.text()).not.toContain("grant_selected");
    expect(await check.json()).toEqual({
      grant: { id: "grant_selected", expires_at: NOW + 3600, clears: ["5h"] },
    });
    // An immediate second upstream request would be rate limited.
    answers[USAGE_URL] = [429, { message: "private response body" }];
    expect(await (await handle(grantRequest())).json()).toMatchObject({ grant: { id: "grant_selected" } });
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);

    c.clock = NOW + 61;
    mono += 61;
    cliproxy.retryAfter = "0";
    const throttled = await handle(grantRequest());
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("60");
    c.clock += 59;
    mono += 59;
    expect((await handle(grantRequest())).headers.get("retry-after")).toBe("1");
    const backedOffPool = (await (await handle(get("/v1/usage/claude"))).json()) as { accounts: Fields[] };
    expect(backedOffPool.accounts[0]).toMatchObject({ detail: "HTTP 429", read_at: NOW });
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(2);
    expect(serviceErr).toContain("claude usage reset: HTTP 429");
    expect(serviceErr).not.toContain("private response body");
    expect(serviceErr).not.toContain("alice@example.com");

    c.clock += 1;
    mono += 1;
    answers[USAGE_URL] = [200, grantUsage("new_grant")];
    expect(await (await handle(grantRequest())).json()).toMatchObject({ grant: { id: "new_grant" } });
  });

  test("a relogin in the same slot and a grant expiry both reject a cached confirmation", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("grant_old", NOW + 30)];
    expect(await (await handle(grantRequest())).json()).toMatchObject({ grant: { id: "grant_old" } });
    c.clock += 31;
    mono += 31;
    expect(await (await handle(grantRequest())).json()).toEqual({ grant: null });
    expect(cliproxy.upstreamCalls()).toHaveLength(1);

    const replacement = { ...cliproxy.files[0], modtime: iso(NOW + 31) };
    cliproxy.files[0] = replacement;
    answers[USAGE_URL] = [200, grantUsage("grant_new")];
    expect((await handle(grantRequest())).status).toBe(409);
    expect(await (await handle(grantRequest(replacement))).json()).toMatchObject({
      grant: { id: "grant_new" },
    });
    expect(cliproxy.upstreamCalls()).toHaveLength(2);
  });

  test("a credential changed during the usage call cannot yield a reservable grant", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("grant_before")];
    cliproxy.onRelay = (call) => {
      if (call.auth_index === "a1") {
        cliproxy.files[0] = { ...cliproxy.files[0], modtime: iso(NOW + 1) };
      }
    };
    const checked = await handle(grantRequest(undefined, "POST", MANAGEMENT_KEY, "grant_before"));
    expect(checked.status).toBe(409);
    expect(await checked.json()).toMatchObject({ code: "credential_changed" });
    expect(cliproxy.upstreamCalls()).toHaveLength(1);
  });

  test("a reservation discards the old observation even when the claim response is lost", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("grant_before")];
    const before = (await (await handle(get("/v1/usage/claude"))).json()) as { accounts: Fields[] };
    expect(before.accounts[0]).toMatchObject({ banked: { count: 1 } });
    const reserve = (id: string) => grantRequest(undefined, "POST", MANAGEMENT_KEY, id);
    expect((await handle(reserve("other_grant"))).status).toBe(409);
    const prepared = await handle(reserve("grant_before"));
    expect(prepared.status).toBe(200);
    const { reservation } = (await prepared.json()) as { reservation: string };
    expect(reservation).toBeTruthy();

    // The claimant disappears without releasing its reservation; an unrelated release cannot unlock it.
    await handle(grantRequest(undefined, "DELETE", MANAGEMENT_KEY, "not-the-reservation"));
    expect((await handle(grantRequest())).status).toBe(409);
    expect((await handle(reserve("grant_before"))).status).toBe(409);
    const held = (await (await handle(get("/v1/usage/claude"))).json()) as { accounts: Fields[] };
    expect(held.accounts[0]).toMatchObject({
      state: "unreadable",
      detail: "a Claude reset is in progress",
      banked: null,
    });
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);

    c.clock += 60;
    mono += 60;
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "180";
    const after = (await (await handle(get("/v1/usage/claude"))).json()) as { accounts: Fields[] };
    expect(after.accounts[0]).toMatchObject({ state: "unreadable", detail: "HTTP 429", banked: null });
    const checked = await handle(grantRequest());
    expect(checked.status).toBe(429);
    expect(checked.headers.get("retry-after")).toBe("180");
    await handle(grantRequest(undefined, "DELETE", MANAGEMENT_KEY, reservation));
    expect((await handle(grantRequest())).status).toBe(429);
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(2);
  });

  test("an older listing cannot evict a read in flight or restore a grant after reservation", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("grant_before")];
    const listed = Promise.withResolvers<void>();
    const oldList = Promise.withResolvers<Response>();
    cliproxy.onList = () => {
      cliproxy.onList = undefined;
      listed.resolve();
      return oldList.promise;
    };
    const oldPool = handle(get("/v1/usage/claude"));
    await listed.promise;

    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    cliproxy.onRelay = async (call) => {
      if (call.auth_index === "a1") {
        started.resolve();
        await resume.promise;
      }
    };
    const preview = handle(grantRequest());
    await started.promise;
    oldList.resolve(Response.json({ files: cliproxy.files.slice(1) }));
    await Bun.sleep(0);
    const confirm = handle(grantRequest(undefined, "POST", MANAGEMENT_KEY, "grant_before"));
    await Bun.sleep(0);
    resume.resolve();
    await Promise.all([preview, oldPool]);
    expect((await confirm).status).toBe(200);
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);

    c.clock += 60;
    mono += 60;
    answers[USAGE_URL] = [429, {}];
    const read = (await (await handle(get("/v1/usage/claude"))).json()) as { accounts: Fields[] };
    expect(read.accounts[0]).toMatchObject({ state: "unreadable", detail: "HTTP 429", banked: null });
  });

  test.each([false, true])(
    "an older list cannot start a second read (removed account: %s)",
    async (removed) => {
      const handle = service();
      const original = cliproxy.files[0] as Fields;
      const current = { ...original, modtime: iso(NOW) };
      const stale = removed ? cliproxy.files.slice(1) : [...cliproxy.files];
      cliproxy.files[0] = current;
      const listed = Promise.withResolvers<void>();
      const oldList = Promise.withResolvers<Response>();
      cliproxy.onList = () => {
        cliproxy.onList = undefined;
        listed.resolve();
        return oldList.promise;
      };
      const oldPool = handle(get("/v1/usage/claude"));
      await listed.promise;

      const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
      answers[USAGE_URL] = [200, grantUsage("selected")];
      expect((await handle(grantRequest(current))).status).toBe(200);
      answers[USAGE_URL] = [429, {}];
      oldList.resolve(Response.json({ files: stale }));
      const pool = (await (await oldPool).json()) as { accounts: Fields[] };
      expect(pool.accounts[0]).toMatchObject({ label: "work", banked: { count: 1 }, detail: null });
      expect(await (await handle(grantRequest(current))).json()).toMatchObject({ grant: { id: "selected" } });
      expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);
    },
  );

  test("a pool response held open through a reset cannot return the pre-claim banked count", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("before_claim")];
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    cliproxy.onRelay = async (call) => {
      if (call.auth_index === "b2") {
        started.resolve();
        await resume.promise;
      }
    };
    const oldPool = handle(get("/v1/usage/claude"));
    await started.promise;
    const prepared = await handle(grantRequest(undefined, "POST", MANAGEMENT_KEY, "before_claim"));
    expect(prepared.status).toBe(200);
    const { reservation } = (await prepared.json()) as { reservation: string };
    answers[USAGE_URL] = [429, {}];
    await handle(grantRequest(undefined, "DELETE", MANAGEMENT_KEY, reservation));
    resume.resolve();

    const pool = (await (await oldPool).json()) as { accounts: Fields[] };
    expect(pool.accounts[0]).toMatchObject({ state: "unreadable", banked: null, detail: "HTTP 429" });
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(2);
  });

  test("metadata changes and disable/enable keep the account's active usage backoff", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "180";
    expect((await handle(grantRequest())).status).toBe(429);
    c.clock += 61;
    mono += 61;
    const newFile = { ...cliproxy.files[0], modtime: iso(c.clock) };
    cliproxy.files[0] = { ...newFile, disabled: true };
    await handle(get("/v1/usage/claude"));
    cliproxy.files[0] = newFile;
    const check = await handle(grantRequest(newFile));
    expect(check.status).toBe(429);
    expect(check.headers.get("retry-after")).toBe("119");
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);
  });

  // CLIProxyAPI's listing of a lapsed login, of a 401 that only cools it down, and after a sign-in
  const DEAD_LOGIN = {
    status: "error",
    status_message: "unauthorized (refresh token invalid)",
    unavailable: true,
  };
  const SIGNED_IN = { status: "active", status_message: "", unavailable: false };
  const UNAUTHORIZED_COOLDOWN = {
    status: "error",
    status_message: "unauthorized",
    unavailable: true,
    next_retry_after: iso(NOW + 1800),
  };

  test("a 429 wait from a lapsed login ends on the first listing that shows it signed in again", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    const good = answers[USAGE_URL] as [number, unknown];
    const callsTo = () => cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1").length;
    const work = async () =>
      (((await (await handle(get("/v1/usage/claude"))).json()) as Fields).accounts as Fields[])[0] as Fields;
    Object.assign(cliproxy.files[0] as Fields, DEAD_LOGIN);
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "3600";
    expect(await work()).toMatchObject({ state: "unreadable", detail: "HTTP 429" });
    // still lapsed: left alone
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 61;
    expect(await work()).toMatchObject({ state: "unreadable", detail: "HTTP 429" });
    expect(callsTo()).toBe(1);
    // signed in again: the file is rewritten in place, and the next listing ends the wait
    Object.assign(cliproxy.files[0] as Fields, SIGNED_IN, {
      modtime: iso(c.clock),
      last_refresh: iso(c.clock),
    });
    answers[USAGE_URL] = good;
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 122;
    expect(await work()).toMatchObject({ state: "ok", detail: null, read_at: NOW + 122 });
    expect(callsTo()).toBe(2);
  });

  test("a reset check after the sign-in ends a lapsed login's wait without waiting for the pool", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    Object.assign(cliproxy.files[0] as Fields, DEAD_LOGIN);
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "3600";
    await handle(get("/v1/usage/claude"));
    const signedIn = Object.assign(cliproxy.files[0] as Fields, SIGNED_IN, {
      modtime: iso(NOW + 61),
      last_refresh: iso(NOW + 61),
    });
    answers[USAGE_URL] = [200, grantUsage("grant_after_sign_in")];
    c.clock = NOW + 61;
    const check = await handle(grantRequest({ ...signedIn }));
    expect(check.status).toBe(200);
    expect(await check.json()).toMatchObject({ grant: { id: "grant_after_sign_in" } });
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(2);
  });

  test("a read from before the sign-in that answers 429 after it sets no wait the sign-in already ended", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    Object.assign(cliproxy.files[0] as Fields, DEAD_LOGIN);
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "3600";
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let relays = 0;
    cliproxy.onRelay = async (body) => {
      if (body.auth_index !== "a1") return;
      relays += 1;
      if (relays === 1) await held;
      else answers[USAGE_URL] = [200, grantUsage("grant_after_sign_in")];
    };
    // the pool reads the lapsed login, and its upstream call is still open when the account is signed in
    const pool = handle(get("/v1/usage/claude"));
    while (relays === 0) await Bun.sleep(1);
    const signedIn = Object.assign(cliproxy.files[0] as Fields, SIGNED_IN, {
      modtime: iso(NOW),
      last_refresh: iso(NOW),
    });
    const listings = () => cliproxy.calls.filter((call) => call.path === "/v0/management/auth-files").length;
    const check = handle(grantRequest({ ...signedIn }));
    // the reset check has listed the account signed in and waits on the open read
    while (listings() < 2) await Bun.sleep(1);
    await Bun.sleep(1);
    release();
    await pool;
    const answered = await check;
    expect(answered.status).toBe(200);
    expect(await answered.json()).toMatchObject({ grant: { id: "grant_after_sign_in" } });
    expect(relays).toBe(2);
  });

  test.each([
    ["a good login", SIGNED_IN],
    ["a 401 cooldown", UNAUTHORIZED_COOLDOWN],
    ["a quota error", { status: "error", status_message: "quota exhausted", unavailable: true }],
    [
      "an active login with an old message",
      { status: "active", status_message: "unauthorized", unavailable: false },
    ],
  ])("a 429 wait from %s outlives a token refresh", async (_, listed) => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    const good = answers[USAGE_URL] as [number, unknown];
    Object.assign(cliproxy.files[0] as Fields, listed);
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "3600";
    await handle(get("/v1/usage/claude"));
    // CLIProxyAPI refreshes the token and rewrites the file; the login is good
    Object.assign(cliproxy.files[0] as Fields, SIGNED_IN, {
      modtime: iso(NOW + 61),
      last_refresh: iso(NOW + 61),
    });
    answers[USAGE_URL] = good;
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 61;
    const body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    expect((body.accounts as Fields[])[0]).toMatchObject({ state: "unreadable", detail: "HTTP 429" });
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);
  });

  test("a pool snapshot expires with its oldest fresh Claude observation", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [200, grantUsage("grant_before")];
    await handle(grantRequest());
    c.clock += 59;
    mono += 59;
    await handle(get("/v1/usage/claude"));
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(1);
    c.clock += 1;
    mono += 1;
    const after = (await (await handle(get("/v1/usage/claude"))).json()) as { accounts: Fields[] };
    expect(after.accounts[0]?.read_at).toBe(NOW + 60);
    expect(cliproxy.upstreamCalls().filter((call) => call.auth_index === "a1")).toHaveLength(2);
  });

  test("a reset of a chosen kind: the check names that kind's grant, and only it can be reserved", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    // as Claude answered on 9 Dec 2026: a weekly grant in line, a spent and a usable Fable reset
    const grant = (id: string, fields: Fields) => ({
      id,
      label: id,
      paused: false,
      ends_at: iso(NOW + 86400),
      ...fields,
    });
    answers[USAGE_URL] = [
      200,
      {
        seven_day: { utilization: 100, resets_at: iso(NOW + 3 * 86400) },
        cedar_ember: {
          eligible: true,
          next_grant_id: "weekly_now",
          grants: [
            grant("weekly_now", {
              type: "weekly",
              resets_left: 1,
              usable_now: true,
              clears: ["seven_day", "seven_day_overage_included"],
            }),
            grant("fable_spent", {
              type: "full",
              resets_left: 0,
              usable_now: false,
              clears: ["seven_day_overage_included"],
              gives_back_weekly: true,
            }),
            grant("fable_next", {
              type: "full",
              resets_left: 2,
              usable_now: true,
              clears: ["seven_day_overage_included"],
              gives_back_weekly: true,
              ends_at: iso(NOW + 90 * 86400),
            }),
          ],
        },
      },
    ];
    expect(
      await (await handle(grantRequest(undefined, "GET", MANAGEMENT_KEY, "unused", "fable"))).json(),
    ).toEqual({
      grant: {
        id: "fable_next",
        expires_at: NOW + 90 * 86400,
        clears: ["Fable"],
        kind: "fable",
        gives_back_weekly: true,
      },
    });
    // without a kind: Claude's next grant in line, in the shared windows' names, as before
    expect(await (await handle(grantRequest())).json()).toEqual({
      grant: { id: "weekly_now", expires_at: NOW + 86400, clears: ["7d"] },
    });
    expect(
      await (await handle(grantRequest(undefined, "GET", MANAGEMENT_KEY, "unused", "weekly"))).json(),
    ).toMatchObject({
      grant: { id: "weekly_now", clears: ["7d", "Fable"], kind: "weekly", gives_back_weekly: false },
    });
    expect(
      await (await handle(grantRequest(undefined, "GET", MANAGEMENT_KEY, "unused", "session"))).json(),
    ).toEqual({ grant: null });
    expect((await handle(grantRequest(undefined, "GET", MANAGEMENT_KEY, "unused", "opus"))).status).toBe(400);
    // a confirmation names the kind's grant; another kind's grant is refused
    const wrong = await handle(grantRequest(undefined, "POST", MANAGEMENT_KEY, "weekly_now", "fable"));
    expect(wrong.status).toBe(409);
    expect(await wrong.json()).toMatchObject({ code: "grant_changed" });
    const reserved = await handle(grantRequest(undefined, "POST", MANAGEMENT_KEY, "fable_next", "fable"));
    expect(reserved.status).toBe(200);
    const { reservation } = (await reserved.json()) as { reservation: string };
    expect(reservation).toEqual(expect.any(String));
    // releasing it goes by the reservation alone, whatever kind the request names
    const released = await handle(grantRequest(undefined, "DELETE", MANAGEMENT_KEY, reservation, "opus"));
    expect([released.status, await released.json()]).toEqual([200, { released: true }]);
    // the grant ids stay off the pool clients' answer
    c.clock += 61;
    mono += 61;
    const pool = await (await handle(get("/v1/usage/claude"))).text();
    expect(pool).not.toContain("fable_next");
  });

  test("reset kinds follow Claude Code: a reset giving back weekly use is Fable's; the rest by type or clears", () => {
    const g = (fields: Fields) => ({ resets_left: 1, paused: false, ...fields });
    const groups = claudeResetGroups(
      {
        cedar_ember: {
          eligible: true,
          grants: [
            g({ type: "full", clears: ["seven_day_overage_included"], gives_back_weekly: true }),
            g({ clears: ["five_hour"] }),
            g({ clears: ["seven_day"] }),
            g({ clears: ["five_hour", "seven_day"] }),
            g({ type: "weekly", clears: ["seven_day"], paused: true }), // paused: not offered
            g({ type: "weekly", resets_left: 0, usable_now: false }), // nothing left: not offered
            "not a grant",
          ],
        },
      },
      NOW,
    );
    expect(groups?.map((x) => [x.kind, x.count, x.clears])).toEqual([
      ["session", 1, ["5h"]],
      ["weekly", 1, ["7d"]],
      ["fable", 1, ["Fable"]],
      ["full", 1, ["5h", "7d"]],
    ]);
    expect(claudeResetGroups({ seven_day: null }, NOW)).toBeNull();
    // a plan with no resets has none; an account Claude does not take as eligible spends none now
    const usable = g({ id: "w1", type: "weekly", usable_now: true });
    expect(
      claudeResetGroups(
        { cedar_ember: { eligible: false, ineligible_reason: "tier", grants: [usable] } },
        NOW,
      ),
    ).toEqual([]);
    // resets unknown (the server did not take the client for Claude Code): unknown, as banked is
    expect(
      claudeResetGroups(
        { cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [usable] } },
        NOW,
      ),
    ).toBeNull();
    // an account Claude does not take as eligible for another reason spends none now
    expect(
      claudeResetGroups(
        { cedar_ember: { eligible: false, ineligible_reason: "other", grants: [usable] } },
        NOW,
      )?.map((x) => x.next),
    ).toEqual([null]);
    // counted and dated as banked counts them; a reset for windows agent-pace cannot name is not offered
    const odd = claudeResetGroups(
      {
        cedar_ember: {
          eligible: true,
          grants: [
            g({
              type: "weekly",
              clears: ["seven_day_overage_included", "seven_day"],
              ends_at: iso(NOW - 60),
            }),
            g({ type: "weekly", clears: ["seven_day"], ends_at: iso(NOW + 600) }),
            g({ type: "weekly", clears: ["seven_day"], paused: 1 }),
            g({ type: "weekly", clears: ["seven_day"], resets_left: 1.5 }),
            g({ type: "weekly", clears: ["seven_day_opus"] }),
            g({ type: "full", clears: ["some_new_key"] }),
          ],
        },
      },
      NOW,
    );
    expect(odd).toEqual([
      {
        kind: "weekly",
        count: 2,
        next: null,
        expiresAt: NOW + 600,
        clears: ["7d", "Fable"],
        givesBackWeekly: false,
      },
    ]);
    // only the reason itself names a plan with no resets, as before
    const listed = {
      cedar_ember: { eligible: false, ineligible_reason: ["tier"], grants: [g({ clears: ["seven_day"] })] },
    };
    expect(claudeBanked(listed).banked?.count).toBe(1);
  });

  test("an invalid reset count or a reset for other windows is never offered", async () => {
    const handle = service();
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    const malformed = grantUsage("model_only") as { cedar_ember: { grants: Fields[] } };
    const encoded = JSON.stringify(malformed).replace('"resets_left":1', '"resets_left":1.0');
    expect(claudeResetGrant(parseJson(encoded), NOW)?.id).toBe("model_only");
    (malformed.cedar_ember.grants[0] as Fields).resets_left = true;
    answers[USAGE_URL] = [200, malformed];
    expect(await (await handle(grantRequest())).json()).toEqual({ grant: null });
    c.clock += 61;
    mono += 61;
    answers[USAGE_URL] = [200, grantUsage("model_only", NOW + 3600, ["opus_weekly"])];
    expect(await (await handle(grantRequest())).json()).toEqual({ grant: null });
    // nor as a reset of a kind: it does not say it clears a window agent-pace can name
    for (const kind of ["session", "weekly", "full"]) {
      expect(
        await (await handle(grantRequest(undefined, "GET", MANAGEMENT_KEY, "unused", kind))).json(),
      ).toEqual({
        grant: null,
      });
    }
    const body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    expect((body.accounts as Fields[])[0]?.reset_kinds).toEqual([]);
  });

  test("limits tells a window that has not started from one the plan does not have", async () => {
    // a plan without a 5-hour limit answers five_hour: null; a 5-hour window not started yet
    // is there without a resets_at; neither is a window to pace
    (cliproxy.answers.a1 as Record<string, [number, unknown]>)[USAGE_URL] = [
      200,
      { five_hour: null, seven_day: { utilization: 72, resets_at: iso(NOW + 86400) } },
    ];
    (cliproxy.answers.b2 as Record<string, [number, unknown]>)[USAGE_URL] = [
      200,
      {
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 6, resets_at: iso(NOW + 86400) },
      },
    ];
    const body = (await (await service()(get("/v1/usage/claude"))).json()) as Fields;
    const [noSession, notStarted] = body.accounts as Fields[];
    expect(noSession?.windows).toEqual([{ name: "7d", used: 72, resets_at: NOW + 86400, length_s: 604800 }]);
    expect(noSession?.limits).toEqual(["7d"]);
    expect(notStarted?.windows).toEqual([{ name: "7d", used: 6, resets_at: NOW + 86400, length_s: 604800 }]);
    expect(notStarted?.limits).toEqual(["5h", "7d"]);
  });

  test("a model's own weekly limit: what is read, what is left out, and when its resets are unknown", () => {
    const scoped = (display_name: unknown, percent: unknown, resets_at: unknown) => ({
      kind: "weekly_scoped",
      percent,
      resets_at,
      scope: { model: { id: null, display_name } },
    });
    const fableGrant = (fields: Fields = {}) => ({
      label: "Fable reset",
      type: "full",
      resets_left: 1,
      ends_at: iso(NOW + 86400),
      clears: ["seven_day_overage_included"],
      paused: false,
      ...fields,
    });
    const data = {
      seven_day: { utilization: 10, resets_at: iso(NOW + 86400) },
      limits: [
        { kind: "weekly_all", percent: 10, resets_at: iso(NOW + 86400), scope: null },
        { ...scoped("Opus", 10, iso(NOW + 86400)), kind: "weekly_all" }, // not a model's own week
        scoped("  Fable 5.1 ", 5, NOW + 3600), // unix seconds, as Claude Code also reads them
        scoped("Fable 5.1", 99, NOW + 7200), // the same model again: the first one counts
        scoped("Haiku", 7, iso(NOW + 86400)), // no reset names its window
        scoped("Sonnet", true, null), // no use or reset time: listed, without a window
        scoped("Opus", 3, Number.POSITIVE_INFINITY), // no reset time it can be
        scoped(null, 1, iso(NOW)),
        scoped("x".repeat(65), 1, iso(NOW)),
        { kind: "weekly_scoped", percent: 1, resets_at: iso(NOW), scope: null },
        "not an entry",
      ],
      cedar_ember: {
        eligible: true,
        grants: [
          fableGrant(),
          fableGrant({ paused: true }),
          fableGrant({ resets_left: 0 }),
          fableGrant({ clears: ["seven_day", "seven_day_overage_included"], ends_at: null }),
          fableGrant({ clears: null }), // no list: it does not say it clears a model's window
        ],
      },
    };
    expect(claudeModels(data, NOW)).toEqual([
      {
        model: "Fable 5.1",
        window: { name: "7d", used: 5, lengthS: 604800, observedAt: NOW, resetsAt: NOW + 3600 },
        banked: {
          count: 2,
          credits: [
            { expiresAt: NOW + 86400, title: "Fable reset", clears: ["Fable"] },
            { expiresAt: null, title: "Fable reset", clears: ["7d", "Fable"] },
          ],
        },
      },
      {
        model: "Haiku",
        window: { name: "7d", used: 7, lengthS: 604800, observedAt: NOW, resetsAt: NOW + 86400 },
        banked: null,
      },
      // no reset names a key for these models' weeks that Claude Code is known to send
      { model: "Sonnet", window: null, banked: null },
      { model: "Opus", window: null, banked: null },
    ]);
    // reset times as JSON gives them: whole or float seconds, not milliseconds
    const resetOf = (text: string) =>
      claudeModels(parseJson(`{"limits": [${text}]}`), NOW)[0]?.window?.resetsAt;
    const entry = (resetsAt: string) =>
      `{"kind": "weekly_scoped", "percent": 1, "resets_at": ${resetsAt}, "scope": {"model": {"display_name": "Fable"}}}`;
    expect(resetOf(entry("1765000000"))).toBe(1765000000);
    expect(resetOf(entry("1765000000.0"))).toBe(1765000000);
    expect(resetOf(entry("1.765e9"))).toBe(1765000000);
    expect(resetOf(entry("1765000000000"))).toBeUndefined();
    expect(resetOf(entry("0"))).toBeUndefined();
    // the shared windows' banked resets do not change: a Fable-only grant clears nothing they pace
    expect(claudeBanked(data).banked?.count).toBe(2);
    // unknown when the shared resets are unknown, none when the plan gets none
    const fableOnly = { limits: [scoped("Fable", 50, iso(NOW + 86400))] };
    expect(claudeModels(fableOnly, NOW)[0]?.banked).toBeNull();
    const surface = {
      ...fableOnly,
      cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [fableGrant()] },
    };
    expect(claudeModels(surface, NOW)[0]?.banked).toBeNull();
    const tier = {
      ...fableOnly,
      cedar_ember: { eligible: false, ineligible_reason: "tier", grants: [fableGrant()] },
    };
    expect(claudeModels(tier, NOW)[0]?.banked).toEqual({ count: 0, credits: [] });
    // no limits list (or not a list): no models
    expect(claudeModels({ seven_day: data.seven_day }, NOW)).toEqual([]);
    expect(claudeModels({ limits: {} }, NOW)).toEqual([]);
  });

  test("Codex accounts carry their plan, weight and banked resets", async () => {
    const body = (await (await service()(get("/v1/usage/codex"))).json()) as Fields;
    expect(body.accounts).toEqual([
      {
        label: "codex 1",
        plan: "pro",
        weight: null,
        cooling_down: false,
        cooling_until: null,
        cooling_reason: null,
        state: "ok",
        detail: null,
        read_at: NOW,
        windows: [
          { name: "5h", used: 30, resets_at: NOW + 3600, length_s: 18000 },
          { name: "7d", used: 50, resets_at: NOW + 2 * 86400, length_s: 604800 },
        ],
        limits: null,
        banked: { count: 1, credits: [{ expires_at: NOW + 86400, title: "Full reset", clears: null }] },
        models: null,
        reset_kinds: null,
      },
      {
        label: "codex 2",
        plan: "promax",
        weight: 2,
        cooling_down: false,
        cooling_until: null,
        cooling_reason: null,
        state: "ok",
        detail: null,
        read_at: NOW,
        windows: [
          { name: "5h", used: 10, resets_at: NOW + 4 * 3600, length_s: 18000 },
          { name: "7d", used: 20, resets_at: NOW + 6 * 86400, length_s: 604800 },
        ],
        limits: null,
        banked: { count: 0, credits: [] },
        models: null,
        reset_kinds: null,
      },
    ]);
    // the reset list only for the account the usage says has some; every call a GET
    expect(cliproxy.upstreamCalls().map((b) => [b.auth_index, b.method, b.url])).toEqual([
      ["e5", "GET", CODEX_USAGE_URL],
      ["f6", "GET", CODEX_USAGE_URL],
      ["e5", "GET", CODEX_RESET_CREDITS_URL],
    ]);
    const first = cliproxy.upstreamCalls()[0] ?? {};
    expect((first.header as Fields)["Chatgpt-Account-Id"]).toBe("acct-e");
  });

  test("a cooldown's end and reason reach the answer, never its status message", async () => {
    const at = (index: string) => cliproxy.files.find((f) => f.auth_index === index) as Fields;
    const until = iso(NOW + 86400);
    Object.assign(at("e5"), {
      unavailable: true,
      status_message: '{"error": "upstream-body-should-never-show"}',
      next_retry_after: until.replace("Z", ".001231071Z"),
      cooldowns: [
        { scope: "credential", reason: "credential_quota", retry_at: until, remaining_seconds: 86400 },
        {
          scope: "model",
          model_key: "gpt-6",
          reason: "transient_error",
          retry_at: until,
          remaining_seconds: 86400,
        },
      ],
    });
    // a retry time CLIProxyAPI still lists for an account it routes to again says nothing
    Object.assign(at("f6"), { unavailable: false, next_retry_after: iso(NOW - 60), cooldowns: [] });
    const text = await (await service()(get("/v1/usage/codex"))).text();
    expect(text).not.toContain("upstream-body-should-never-show");
    const [held, free] = (parseJson(text) as Fields).accounts as Fields[];
    // the credential-wide cooldown is a quota limit; a model's other reason does not count then
    expect([held?.cooling_down, held?.cooling_reason]).toEqual([true, "quota"]);
    expect(held?.cooling_until).toBeCloseTo(NOW + 86400.001231, 6);
    expect([free?.cooling_down, free?.cooling_until, free?.cooling_reason]).toEqual([false, null, null]);
  });

  test("a cooldown with no credential-wide entry takes its models' reasons, the first that is no quota limit", async () => {
    const bob = cliproxy.files.find((f) => f.auth_index === "b2") as Fields;
    bob.cooldowns = [
      { scope: "model", model_key: "a", reason: "quota" },
      { scope: "model", model_key: "b", reason: "transient_error" },
      { scope: "model", model_key: "c", reason: "unauthorized" },
    ];
    const body = (await (await service()(get("/v1/usage/claude"))).json()) as Fields;
    const listed = (body.accounts as Fields[])[1];
    expect([listed?.cooling_down, listed?.cooling_until, listed?.cooling_reason]).toEqual([
      true,
      null,
      "transient_error",
    ]);
  });

  test("no token, email or upstream body reaches the answer", async () => {
    const text = await (await service()(get("/v1/usage/claude"))).text();
    for (const secret of [MANAGEMENT_KEY, ACCESS_KEY, "example.com", "sk-ant-should-never-show", "$TOKEN$"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("the answer's keys come in a fixed order", async () => {
    const text = await (await service()(get("/v1/usage/claude"))).text();
    expect(text).toStartWith(
      `{"version": 1, "provider": "claude", "observed_at": ${NOW}.0, "accounts": [{"label": "work", ` +
        `"plan": null, "weight": 3, "cooling_down": false, "cooling_until": null, "cooling_reason": null, ` +
        `"state": "ok", "detail": null, "read_at": ${NOW}.0, ` +
        `"windows": [{"name": "5h", "used": 40.0, "resets_at": ${NOW + 7200}.0, "length_s": 18000}, `,
    );
  });

  test("no ChatGPT account id or email reaches a Codex answer", async () => {
    const response = await service()(get("/v1/usage/codex"));
    expect(response.headers.get("x-agent-pace-hub")).toBe("1");
    const text = await response.text();
    for (const secret of ["acct-e", "acct-f", "codex-erin", MANAGEMENT_KEY, "$TOKEN$"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("an email address as a note does not name the account", async () => {
    (cliproxy.files[0] as Fields).note = "alice@example.com";
    const body = (await (await service()(get("/v1/usage/claude"))).json()) as Fields;
    expect((body.accounts as Fields[])[0]?.label).toBe("claude 1");
  });

  test("a 429 leaves the account alone as long as it asks, with its last reading standing in", async () => {
    const handle = service();
    await handle(get("/v1/usage/claude"));
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    const good = answers[USAGE_URL] as [number, unknown];
    answers[USAGE_URL] = [429, {}];
    cliproxy.retryAfter = "1200";
    const callsTo = (index: string) => cliproxy.upstreamCalls().filter((b) => b.auth_index === index).length;
    // a minute later: asked once, answered 429; its last reading stands in, with why
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 61;
    let body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    let work = (body.accounts as Fields[])[0] as Fields;
    expect([work.state, work.detail, work.read_at, (work.windows as Fields[]).length]).toEqual([
      "ok",
      "HTTP 429",
      NOW,
      2,
    ]);
    expect(callsTo("a1")).toBe(2);
    // within its Retry-After it is not asked again, the others are
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 600;
    body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    expect(callsTo("a1")).toBe(2);
    expect(callsTo("b2")).toBe(3);
    // after it, it is asked again and read
    answers[USAGE_URL] = good;
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 61 + 1200;
    body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    work = (body.accounts as Fields[])[0] as Fields;
    expect([callsTo("a1"), work.detail, work.read_at]).toEqual([3, null, NOW + 61 + 1200]);
  });

  test("a last reading older than half an hour is no reading, and windows that reset since are dropped", async () => {
    const handle = service();
    await handle(get("/v1/usage/claude"));
    const answers = cliproxy.answers.b2 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [500, {}];
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 3601; // claude 2's 5h window reset an hour after NOW
    let body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    let bob = (body.accounts as Fields[])[1] as Fields;
    expect([bob.state, bob.detail, (bob.windows as Fields[]).map((w) => w.name)]).toEqual([
      "unreadable",
      "HTTP 500",
      [],
    ]);
    // read again fresh: a failure ten minutes later keeps it, without the 5h window that has reset
    // and without a model's week that has reset
    const [status, fresh] = (upstreamAnswers().b2 as Record<string, [number, Fields]>)[USAGE_URL] as [
      number,
      Fields,
    ];
    const week = (display_name: string, resets_at: number) => ({
      kind: "weekly_scoped",
      percent: 100,
      resets_at,
      scope: { model: { display_name } },
    });
    answers[USAGE_URL] = [
      status,
      { ...fresh, limits: [week("Fable", NOW + 3000), week("Haiku", NOW + 86400)] },
    ];
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 2000;
    await handle(get("/v1/usage/claude"));
    answers[USAGE_URL] = [500, {}];
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 3601;
    body = (await (await handle(get("/v1/usage/claude"))).json()) as Fields;
    bob = (body.accounts as Fields[])[1] as Fields;
    expect([bob.state, (bob.windows as Fields[]).map((w) => w.name)]).toEqual(["ok", ["7d"]]);
    expect((bob.models as Fields[]).map((m) => [m.model, m.window === null])).toEqual([
      ["Fable", true],
      ["Haiku", false],
    ]);
  });

  test("/v1/hub says it is the service, behind the access key, without reading any account", async () => {
    const handle = service();
    expect((await handle(get("/agent-pace/v1/hub", null))).status).toBe(401);
    const hello = await handle(get("/agent-pace/v1/hub"));
    expect([hello.status, hello.headers.get("x-agent-pace-hub"), await hello.text()]).toEqual([
      200,
      "1",
      '{"version": 1}\n',
    ]);
    expect(cliproxy.calls).toEqual([]);
  });

  test("without the access key, or with another, nothing is read", async () => {
    const handle = service();
    for (const key of [null, "sk-wrong", `${ACCESS_KEY}x`, MANAGEMENT_KEY]) {
      const response = await handle(get("/v1/usage/claude", key));
      expect([response.status, response.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
    }
    expect(cliproxy.calls).toEqual([]);
  });

  test("the tailnet path, other paths and other methods", async () => {
    const handle = service();
    expect((await handle(get("/agent-pace/v1/usage/codex"))).status).toBe(200);
    expect((await handle(get("/v1/usage/gemini"))).status).toBe(404);
    expect((await handle(get("/v0/management/auth-files"))).status).toBe(404);
    const post = await handle(get("/v1/usage/claude", ACCESS_KEY, "POST"));
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET"]);
  });

  test("a provider is read upstream at most once a minute, however many ask", async () => {
    const handle = service();
    await Promise.all([handle(get("/v1/usage/claude")), handle(get("/v1/usage/claude"))]);
    await handle(get("/v1/usage/claude"));
    expect(cliproxy.calls.filter((x) => x.path.endsWith("auth-files"))).toHaveLength(1);
    mono += HUB_CACHE_S + 1;
    await handle(get("/v1/usage/claude"));
    expect(cliproxy.calls.filter((x) => x.path.endsWith("auth-files"))).toHaveLength(2);
  });

  test("a management API that fails is reported and not remembered", async () => {
    const handle = service();
    cliproxy.listStatus = 500;
    const failed = await handle(get("/v1/usage/claude"));
    expect([failed.status, await failed.json()]).toEqual([
      502,
      { error: "CLIProxyAPI's management API answered HTTP 500" },
    ]);
    expect(serviceErr).toBe("agent-pace hub: claude: CLIProxyAPI's management API answered HTTP 500\n");
    cliproxy.listStatus = 200;
    expect((await handle(get("/v1/usage/claude"))).status).toBe(200);
  });

  test("without its key files it answers 503 and calls nothing", async () => {
    const handle = hubHandler(
      { port: 8318, keys: join(c.dir, "missing"), cliproxy: "http://127.0.0.1:8317", state: c.state },
      serviceHost(),
    );
    const response = await handle(get("/v1/usage/claude"));
    expect([response.status, await response.json()]).toEqual([
      503,
      { error: "the hub's access-key file cannot be read" },
    ]);
    expect(cliproxy.calls).toEqual([]);
  });
});

describe("HubServeListener", () => {
  test("it listens on 127.0.0.1 only", () => {
    const keys = writeKeys(c.dir);
    const server = startHub(
      { port: 0, keys, cliproxy: "http://127.0.0.1:8317", state: c.state },
      serviceHost(),
    );
    try {
      expect(server.hostname).toBe("127.0.0.1");
    } finally {
      server.stop(true);
    }
  });
});

describe("HubServeArguments", () => {
  test("defaults beside CLIProxyAPI", () => {
    expect(parseHubArgs(["serve"], c.host())).toEqual({
      kind: "serve",
      options: {
        port: 8318,
        keys: join(c.dir, ".config", "cliproxyapi"),
        cliproxy: "http://127.0.0.1:8317",
        state: join(c.dir, ".local", "state", "agent-pace"),
      },
    });
  });

  test("the management key is only sent to this machine", () => {
    expect(parseHubArgs(["serve", "--cliproxy", "https://hub.example.com:8317"], c.host())).toEqual({
      kind: "error",
      message: "argument --cliproxy: must be CLIProxyAPI on this machine (127.0.0.1, localhost or [::1])",
    });
  });

  test("usage errors and help", async () => {
    expect(parseHubArgs([], c.host())).toEqual({
      kind: "error",
      message: "the following arguments are required: serve",
    });
    expect(await c.runPace("hub", "server")).toEqual([
      "",
      "usage: agent-pace hub serve [-h] [--port PORT] [--keys DIR] [--cliproxy URL] [--state DIR]\n" +
        "agent-pace hub: error: invalid choice: 'server' (choose from 'serve')\n",
    ]);
    expect(c.status).toBe(2);
    const [help] = await c.runPace("hub", "serve", "--help");
    expect(help).toStartWith("usage: agent-pace hub serve [-h] [--port PORT]");
    expect(c.status).toBe(0);
    expect(parseHubArgs(["serve", "--port", "70000"], c.host())).toEqual({
      kind: "error",
      message: "argument --port: not a port: '70000'",
    });
  });

  test("agent-pace hub with nothing after it is a usage error; claude-pace hub is the source's error as before", async () => {
    let err = "";
    const host = {
      ...c.host(),
      stderr: (text: string) => {
        err += text;
      },
    };
    expect(await main(["hub"], "agent-pace", host)).toBe(2);
    expect(err).toEndWith("agent-pace hub: error: the following arguments are required: serve\n");
    const [, sourceErr] = await c.runAs("claude-pace", "hub");
    expect([sourceErr.split("\n").at(-2), c.status]).toEqual([
      "claude-pace: error: unrecognized arguments: hub",
      2,
    ]);
  });

  test("the sources' own help is unchanged: hub is not one of them", async () => {
    const [help] = await c.runPace("--help");
    expect(help).toContain("{claude,codex,plan}");
    expect(help).not.toContain("hub");
  });
});

describe("HubClient", () => {
  test("Claude Code through the hub: the pool, then each account", async () => {
    connect();
    claudeClient();
    const [out, err] = await c.runPace("claude");
    expect(err).toBe("");
    expect(out).toBe(
      // claude 2's 5h resets in an hour and hands back its 25 points of the pool; the 7d pool
      // aims at 100% with no slow down, since work has a reset banked, and work's 30 points of
      // the pool are all that has to be filled before that reset expires
      "12:25 claude pool (2 of 3 accounts): 5h 55% ? 1.75h left (40.0%/h lands on 100.0%) -> " +
        "measuring: start at most 1-2 new lanes | " +
        "7d 65% 0.8%/h (window avg) 84.0h left, runs out in ~45.2h (1.0%/h lands on 100%) -> keep going\n" +
        "banked 7d reset expires Fri 24 Oct 12:25 (in 48.0h): fill its account by then (needs 0.7%/h, now 0.8%/h), " +
        "then redeem it on the hub\n" +
        "  work (weight 3): 5h 40% resets Wed 22 Oct 14:25 (in 2.0h) | 7d 60% resets Sat 25 Oct 12:25 (in 72.0h); " +
        "1 banked, next expires Fri 24 Oct 12:25\n" +
        "  claude 2: 5h 100% resets Wed 22 Oct 13:25 (in 1.0h) | 7d 80% resets Mon 27 Oct 11:25 (in 120.0h); " +
        "cooling down on the hub\n" +
        "  claude 3: disabled on the hub, not in the pool\n" +
        "  claude 4: unreadable (HTTP 401), left out of the pool\n",
    );
    // the leftover local login (CLAUDE_CODE_OAUTH_TOKEN) is never read
    expect(c.requests.map((r) => r.url)).toEqual([
      `${HUB}/agent-pace/v1/hub`,
      `${HUB}/agent-pace/v1/usage/claude`,
    ]);
    expect(c.requests[0]?.headers.get("authorization")).toBe(`Bearer ${ACCESS_KEY}`);
    // the pool keeps its own history, beside the local login's
    expect(readFileSync(join(c.state, "claude-pool-5h.csv"), "utf8")).toBe(`${NOW},55.0,${NOW + 6300}\r\n`);
    expect(existsSync(join(c.state, "claude-5h.csv"))).toBe(false);
  });

  test("Codex through the hub: no app server, no session logs", async () => {
    connect();
    codexClient();
    c.sessionLog(99);
    const [out, err] = await c.runPace("codex");
    expect(err).toBe("");
    expect(out.split("\n").slice(1)).toEqual([
      // codex 1's 50% left is 16.67 points of the pool, out of reach at 0.5%/h in 22 hours
      "banked 7d reset expires Thu 23 Oct 12:25 (in 24.0h): cannot fill its account by then (needs 0.8%/h, peak seen 0.5%/h); " +
        "redeem it on the hub anyway by Thu 23 Oct 10:25, an unused reset is lost",
      "  codex 1 (pro): 5h 30% resets Wed 22 Oct 13:25 (in 1.0h) | 7d 50% resets Fri 24 Oct 12:25 (in 48.0h); " +
        "1 banked, next expires Thu 23 Oct 12:25",
      "  codex 2 (promax, weight 2): 5h 10% resets Wed 22 Oct 16:25 (in 4.0h) | 7d 20% resets Tue 28 Oct 11:25 (in 144.0h)",
      "",
    ]);
    expect(out).toStartWith("12:25 codex pool (2 accounts): 5h 17% ");
    expect(existsSync(c.paths.log)).toBe(false); // codex app-server never started
  });

  test("Codex through the hub: an account the hub holds for a quota limit counts as full until it lets it go", async () => {
    connect();
    codexClient();
    // its limit was reset early, but CLIProxyAPI keeps the cooldown its 429 named
    Object.assign(cliproxy.files.find((f) => f.auth_index === "e5") as Fields, {
      unavailable: true,
      next_retry_after: iso(NOW + 86400),
      cooldowns: [{ scope: "credential", reason: "credential_quota", retry_at: iso(NOW + 86400) }],
    });
    const [out, err] = await c.runPace("codex");
    expect(err).toBe("");
    // (100 + 2 * 10) / 3 and (100 + 2 * 20) / 3
    expect(out).toStartWith("12:25 codex pool (2 accounts): 5h 40% ");
    expect(out).toContain(" | 7d 47% ");
    expect(out).toContain(
      "  codex 1 (pro): 5h 30% resets Wed 22 Oct 13:25 (in 1.0h) | 7d 50% resets Fri 24 Oct 12:25 (in 48.0h); " +
        "1 banked, next expires Thu 23 Oct 12:25; " +
        "held by the hub for a quota limit until Thu 23 Oct 12:25, later than its windows show; counted as full until then\n",
    );
    const json = await c.json("codex");
    const account = ((json.hub as Fields).accounts as Fields[])[0] as Fields;
    expect([account.cooling_down, account.cooling_until, account.cooling_reason, account.held_until]).toEqual(
      [true, iso(NOW + 86400).replace("Z", "+00:00"), "quota", iso(NOW + 86400).replace("Z", "+00:00")],
    );
    expect(readFileSync(join(c.state, "codex-pool-members"), "utf8")).toEndWith(
      "\n\ncodex 1\u00005h\ncodex 1\u00007d",
    );
  });

  test("--json: the pool's windows, and each account with its plan, weight and share", async () => {
    connect();
    codexClient();
    const out = await c.json("codex");
    const windows = out.windows as Fields[];
    expect(windows.map((w) => [w.window, w.used, w.resets_at, w.previous_window_ended_at])).toEqual([
      ["5h", 16.67, iso(NOW + (3600 + 2 * 4 * 3600) / 3).replace("Z", "+00:00"), null],
      ["7d", 30.0, iso(NOW + (2 * 86400 + 2 * 6 * 86400) / 3).replace("Z", "+00:00"), null],
    ]);
    // the accounts' banked resets are the pool's
    expect(out.banked_resets).toEqual({
      known: true,
      count: 1,
      credits: [{ expires_at: iso(NOW + 86400).replace("Z", "+00:00"), title: "Full reset", clears: null }],
      via: "hub",
      note: null,
    });
    const hub = out.hub as Fields;
    expect([hub.url, hub.accounts_in_pool, hub.accounts_enabled, hub.pool_capacity]).toEqual([HUB, 2, 2, 3]);
    expect((hub.accounts as Fields[])[1]).toEqual({
      label: "codex 2",
      plan: "promax",
      weight: 2,
      capacity: 2,
      in_pool: true,
      state: "ok",
      detail: null,
      read_at: iso(NOW).replace("Z", "+00:00"),
      cooling_down: false,
      cooling_until: null,
      cooling_reason: null,
      held_until: null,
      windows: [
        { window: "5h", used: 10.0, resets_at: iso(NOW + 4 * 3600).replace("Z", "+00:00"), hours_left: 4.0 },
        {
          window: "7d",
          used: 20.0,
          resets_at: iso(NOW + 6 * 86400).replace("Z", "+00:00"),
          hours_left: 144.0,
        },
      ],
      banked_resets: { known: true, count: 0, credits: [] },
    });
  });

  test("the pool is paced by its own history", async () => {
    connect();
    claudeClient();
    // the pool's 5h at 43% an hour ago, 49% half an hour ago: 12%/h, to 55 - 25 + 12 * 1.75 = 51%
    // (claude 2 resets in an hour and hands back its 25 points)
    writeFileSync(
      join(c.state, "claude-pool-5h.csv"),
      `${NOW - 3600},43.0,${NOW + 6300}\r\n${NOW - 1800},49.0,${NOW + 6300}\r\n`,
    );
    c.claudeLanes(2);
    const [out] = await c.runPace("claude");
    expect(out.split("\n")[0]).toStartWith(
      "12:25 claude pool (2 of 3 accounts): 5h 55% 12.0%/h 1.75h left, ends ~51%",
    );
  });

  test("an account's reset is no end of the pool's window", async () => {
    connect();
    claudeClient();
    // the readings before an account reset have another mean reset time
    writeFileSync(join(c.state, "claude-pool-5h.csv"), `${NOW - 600},70.0,${NOW + 3000}\r\n`);
    c.sleeps = 2;
    const [out] = await c.runPace("claude", "--watch");
    expect(out).not.toContain("window reset");
    expect(((await c.json("claude")).windows as Fields[])[0]?.previous_window_ended_at).toBeNull();
  });

  test("an account that resets before the pool hands its window back: the pool is not out early", async () => {
    connect();
    claudeClient();
    const a1 = cliproxy.answers.a1 as Record<string, [number, Fields]>;
    a1[USAGE_URL] = [200, { ...(a1[USAGE_URL] as [number, Fields])[1], cedar_ember: null }]; // nothing banked
    cliproxy.answers.b2 = {
      [USAGE_URL]: [
        200,
        {
          five_hour: { utilization: 100, resets_at: iso(NOW + 3600) },
          seven_day: { utilization: 80, resets_at: iso(NOW + 86400) },
        },
      ],
    };
    const [out] = await c.runPace("claude");
    // the pool's 7d: 65% used, resetting in (3 * 72 + 24) / 4 = 60h at 65 / 108 = 0.6%/h; claude 2
    // resets in 24h and hands back its 20 points, so it ends ~65 - 20 + 0.6 * 60 = 81%, not past 100%
    expect(out.split("\n")[0]).toContain(" | 7d 65% 0.6%/h (window avg) 60.0h left, ends ~81% ");
    expect(out).not.toContain("slow down");
  });

  test("a pool that runs dry before an account hands its window back is out", () => {
    // 10 points left at 1%/h: dry in 10h, before 25 points come back at 20h
    expect(hoursToEmpty(90, 1, [[20, 25]])).toBe(10);
    // back at 5h, with 5 points still left: 5 + (5 + 25) / 1
    expect(hoursToEmpty(90, 1, [[5, 25]])).toBe(35);
    expect(hoursToEmpty(90, 1, null)).toBe(10);
    expect(hoursToEmpty(90, null, [[5, 25]])).toBeNull();
  });

  test("an account whose plan has no 5-hour limit is not in the pool's 5h", async () => {
    connect();
    claudeClient();
    cliproxy.answers.b2 = {
      [USAGE_URL]: [
        200,
        { five_hour: null, seven_day: { utilization: 80, resets_at: iso(NOW + 5 * 86400) } },
      ],
    };
    const [out] = await c.runPace("claude");
    // work's 40% alone, not (3 * 40 + 1 * 0) / 4 = 30%
    expect(out).toStartWith("12:25 claude pool (2 of 3 accounts): 5h 40% ");
  });

  /**
   * The Claude pool on 2 Dec 2026, as the hub's limits page read it: two accounts whose plans
   * limit the 5h (one with a session running, one whose week is spent and has none) and two
   * whose plans do not.
   */
  function weekSpentPool(): void {
    const file = (n: number, extra: Fields = {}): Fields => ({
      id: `claude-${n}.json`,
      auth_index: `k${n}`,
      name: `claude-${n}.json`,
      provider: "claude",
      disabled: false,
      note: `claude ${n}`,
      ...extra,
    });
    cliproxy.files = [file(4), file(5), file(6), file(8, { unavailable: true })];
    const week = (used: number, h: number) => ({ utilization: used, resets_at: iso(NOW + h * 3600) });
    cliproxy.answers = {
      k4: { [USAGE_URL]: [200, { five_hour: week(42, 3), seven_day: week(63, 135) }] },
      k5: { [USAGE_URL]: [200, { five_hour: null, seven_day: week(48, 137) }] },
      k6: { [USAGE_URL]: [200, { five_hour: null, seven_day: week(0, 160) }] },
      k8: {
        [USAGE_URL]: [200, { five_hour: { utilization: 0, resets_at: null }, seven_day: week(100, 132) }],
      },
    };
  }

  test("an account whose week is spent counts as full in the pool's 5h, which others keep serving past", async () => {
    connect();
    claudeClient();
    weekSpentPool();
    // the 5h pool burned 18%/h over the last half hour: it runs out in ~1.6h, before claude 4's
    // session resets in 3h, but claude 5 and 6 have no 5h limit and keep the hub serving
    writeFileSync(
      join(c.state, "claude-pool-5h.csv"),
      `${NOW - 1800},62.0,${NOW + 3 * 3600}\r\n${NOW - 900},66.5,${NOW + 3 * 3600}\r\n`,
    );
    const [out, err] = await c.runPace("claude");
    expect(err).toBe("");
    // (42 + 100) / 2 = 71% used, as the hub's limits page says (29% left), not (42 + 0) / 2; the
    // 5h says no slow down and binds no lanes, the week does
    expect(out.split("\n")[0]).toBe(
      "12:25 claude pool (4 accounts): 5h 71% 18.0%/h 3.0h left, runs out in ~1.6h " +
        "[accounts without a 5h limit keep the hub serving] | " +
        "7d 53% 2.0%/h (window avg) 141.0h left, runs out in ~24.2h (0.7%/h lands on 100.0%) " +
        "-> slow down: keep 1 lane running, start nothing new",
    );
    const windows = (await c.json("claude")).windows as Fields[];
    expect(windows.map((w) => [w.window, w.used, w.status, w.target, w.lane_binding])).toEqual([
      ["5h", 71.0, "info", null, false],
      ["7d", 52.75, "over", 100.0, true],
    ]);
    // the week leads the alerts: its slow down alerts, though the 5h says nothing
    const [alerts] = await c.runPace("claude", "--alerts-only");
    expect(alerts).toStartWith("12:25 claude pool (4 accounts): 5h 71% ");
  });

  test("a week that starts blocking an account's 5h starts only the 5h's history over", async () => {
    connect();
    claudeClient();
    weekSpentPool();
    const k8 = cliproxy.answers.k8 as Record<string, [number, unknown]>;
    const spent = k8[USAGE_URL] as [number, unknown];
    k8[USAGE_URL] = [
      200,
      {
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 99, resets_at: iso(NOW + 132 * 3600) },
      },
    ];
    c.clock = NOW - 120;
    await c.runPace("claude");
    k8[USAGE_URL] = spent;
    connect();
    c.clock = NOW;
    await c.runPace("claude");
    // the 5h jumped from 21% to 71%: its history starts over; the week's goes on
    expect(readFileSync(join(c.state, "claude-pool-5h.csv"), "utf8")).toBe(
      `${NOW},71.0,${NOW + 3 * 3600}\r\n`,
    );
    expect(readFileSync(join(c.state, "claude-pool-7d.csv"), "utf8").split("\r\n")).toHaveLength(3);
    expect(readFileSync(join(c.state, "claude-pool-members"), "utf8")).toEndWith("\n\nclaude 8\u00005h");
  });

  test("a week that stops blocking an account's 5h starts only the 5h's history over", async () => {
    connect();
    claudeClient();
    weekSpentPool();
    c.clock = NOW - 120;
    await c.runPace("claude");
    // claude 8's week resets: its 5h is all there again
    const k8 = cliproxy.answers.k8 as Record<string, [number, unknown]>;
    k8[USAGE_URL] = [
      200,
      {
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 0, resets_at: iso(NOW + 168 * 3600) },
      },
    ];
    connect();
    c.clock = NOW;
    await c.runPace("claude");
    expect(readFileSync(join(c.state, "claude-pool-5h.csv"), "utf8")).toBe(
      `${NOW},21.0,${NOW + 3 * 3600}\r\n`,
    );
    expect(readFileSync(join(c.state, "claude-pool-7d.csv"), "utf8").split("\r\n")).toHaveLength(3);
    expect(readFileSync(join(c.state, "claude-pool-members"), "utf8")).not.toContain("\n\n");
  });

  test("plan reads both pools", async () => {
    connect();
    claudeClient();
    codexClient();
    const [out, err] = await c.runPace("plan");
    expect(err).toBe("");
    const lines = out.split("\n");
    expect(lines[1]).toStartWith("  12:25 claude pool (2 of 3 accounts): ");
    expect(lines[2]).toEndWith("then redeem it on the hub");
    expect(lines[3]).toStartWith("    work (weight 3): 5h 40%");
    expect(lines.find((l) => l.startsWith("  12:25 codex pool (2 accounts): "))).toBeDefined();
    expect(lines).toContain(
      "    codex 2 (promax, weight 2): 5h 10% resets Wed 22 Oct 16:25 (in 4.0h) | 7d 20% resets Tue 28 Oct 11:25 (in 144.0h)",
    );
  });

  test("weight 0 leaves an account out of the pool", async () => {
    connect();
    claudeClient();
    (cliproxy.files[0] as Fields).weight = 0;
    const [out] = await c.runPace("claude");
    expect(out).toStartWith("12:25 claude pool (1 of 3 accounts): 5h 100% ");
    expect(out).toContain("  work (weight 0): 5h 40% ");
    expect(out).toContain("; 1 banked, next expires Fri 24 Oct 12:25; weight 0, left out of the pool\n");
  });

  test("no account readable is a failed reading, not the end of a watch", async () => {
    connect();
    claudeClient();
    cliproxy.files = cliproxy.files.filter((f) => f.auth_index === "d4");
    const [out, err] = await c.runPace("claude");
    expect([out, err, c.status]).toEqual([
      "",
      "agent-pace: no Claude account on the hub can be read now (claude 1 unreadable (HTTP 401))\n",
      0,
    ]);
  });

  test("a rejected access key, and a hub without agent-pace", async () => {
    connect();
    claudeClient({ ANTHROPIC_BASE_URL: HUB, ANTHROPIC_AUTH_TOKEN: "sk-stale" });
    const settings = join(c.env.CLAUDE_CONFIG_DIR as string, "settings.json");
    expect(await c.runPace("claude")).toEqual([
      "",
      `agent-pace: the hub at ${HUB} rejected the access key in ${settings}\n`,
    ]);
    expect(c.status).toBe(1);
  });

  test("an address that is no agent-pace hub (a gateway, a hub without the service) reads this machine as before", async () => {
    c.hubFetch = async () => new Response("", { status: 404 }); // no x-agent-pace-hub header
    claudeClient();
    const [out, err] = await c.runPace("claude");
    expect(err).toBe("");
    expect(out).toStartWith("12:25 claude: 5h 6% ");
    expect(c.requests.map((r) => r.url)).toEqual([`${HUB}/agent-pace/v1/hub`, LOCAL_CLAUDE_USAGE_URL]);
    c.hubFetch = async () => new Response('{"detail": "Not Found"}', { status: 401 });
    expect((await c.runPace("claude"))[0]).toStartWith("12:25 claude: 5h 6% ");
  });

  test("the access key is never sent over plain http to another machine", async () => {
    claudeClient({ ANTHROPIC_BASE_URL: "http://hub.test:8317", ANTHROPIC_AUTH_TOKEN: ACCESS_KEY });
    const [out] = await c.runPace("claude");
    expect(out).toStartWith("12:25 claude: 5h 6% ");
    expect(c.requests.map((r) => r.url)).toEqual([LOCAL_CLAUDE_USAGE_URL]);
  });

  test("settings without the hub's two entries read this machine's own login, as before", async () => {
    claudeClient({ ANTHROPIC_BASE_URL: HUB }); // no token: not a hub client
    const [out] = await c.runPace("claude");
    expect(out).toStartWith("12:25 claude: 5h 6% ");
    expect(c.requests.map((r) => r.url)).toEqual([LOCAL_CLAUDE_USAGE_URL]);
  });

  test("a Codex config with another provider reads Codex as before", async () => {
    writeFileSync(join(c.env.CODEX_HOME as string, "config.toml"), 'model_provider = "openai"\n');
    const [out] = await c.runPace("codex");
    expect(out).toStartWith("12:25 codex: 7d 68% ");
  });

  test("a Codex provider with its key in env_key, and one with no key at all", async () => {
    connect();
    const config = join(c.env.CODEX_HOME as string, "config.toml");
    writeFileSync(
      config,
      `model_provider = "cliproxy"\n[model_providers.cliproxy]\nbase_url = "${HUB}/v1"\nenv_key = "HUB_KEY"\n`,
    );
    c.env.HUB_KEY = ACCESS_KEY;
    expect((await c.runPace("codex"))[0]).toStartWith("12:25 codex pool (2 accounts): ");
    delete c.env.HUB_KEY;
    const [out] = await c.runPace("codex"); // nothing to ask the hub with: Codex as before
    expect(out).toStartWith("12:25 codex: 7d 68% ");
  });

  test("an account leaving the pool starts the pool's history over, not a burst of burn", async () => {
    connect();
    claudeClient();
    c.clock = NOW - 120;
    await c.runPace("claude");
    // claude 2 becomes unreadable on a hub that has no last reading of it (just restarted)
    const answers = cliproxy.answers.b2 as Record<string, [number, unknown]>;
    answers[USAGE_URL] = [500, {}];
    connect();
    c.clock = NOW;
    const [out] = await c.runPace("claude");
    expect(out).toStartWith("12:25 claude pool (1 of 3 accounts): 5h 40% ? ");
    expect(readFileSync(join(c.state, "claude-pool-5h.csv"), "utf8")).toBe(`${NOW},40.0,${NOW + 7200}\r\n`);
    expect(readFileSync(join(c.state, "claude-pool-members"), "utf8")).toBe(
      "work\u00003\u0000fresh\u00005h,7d",
    );
  });

  test("an account standing in with an older reading, and read again, starts the history over each time", async () => {
    const handle = service();
    c.hubFetch = async (url, init) =>
      handle(new Request(`http://127.0.0.1:8318${new URL(url).pathname.slice("/agent-pace".length)}`, init));
    claudeClient();
    await c.runPace("claude");
    const answers = cliproxy.answers.a1 as Record<string, [number, unknown]>;
    const good = answers[USAGE_URL] as [number, unknown];
    answers[USAGE_URL] = [500, {}];
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 120;
    const [out] = await c.runPace("claude");
    expect(out).toContain("  work (weight 3): 5h 40% ");
    expect(out).toContain("; as read Wed 22 Oct 12:25 (now HTTP 500); ");
    expect(readFileSync(join(c.state, "claude-pool-members"), "utf8")).toContain("work\u00003\u0000stale");
    expect(readFileSync(join(c.state, "claude-pool-5h.csv"), "utf8").split("\r\n")).toHaveLength(2);
    answers[USAGE_URL] = good;
    mono += HUB_CACHE_S + 1;
    c.clock = NOW + 240;
    await c.runPace("claude");
    expect(readFileSync(join(c.state, "claude-pool-members"), "utf8")).toContain("work\u00003\u0000fresh");
    expect(readFileSync(join(c.state, "claude-pool-5h.csv"), "utf8").split("\r\n")).toHaveLength(2);
  });

  test("a hub met for the first time is known before its accounts are read", async () => {
    connect();
    claudeClient();
    const usage = c.hubFetch as (url: string, init: RequestInit) => Promise<Response>;
    // the accounts cannot be read yet, but the hub has said it is one: no fallback to this machine
    c.hubFetch = async (url, init) =>
      url.endsWith("/v1/hub") ? usage(url, init) : Promise.reject(new Error("still reading upstream"));
    const [out, err] = await c.runPace("claude");
    expect(out).toBe("");
    expect(err).toStartWith("agent-pace: <urlopen error ");
    expect(readFileSync(join(c.state, "claude-pool-hub"), "utf8")).toBe(HUB);
    expect(c.requests.map((r) => r.url)).not.toContain(LOCAL_CLAUDE_USAGE_URL);
  });

  test("a hub that answers /v1/hub with an error is still the hub", async () => {
    claudeClient();
    c.hubFetch = async () =>
      new Response('{"error": "the hub\'s access-key file cannot be read"}\n', {
        status: 503,
        headers: { "x-agent-pace-hub": "1" },
      });
    expect(await c.runPace("claude")).toEqual([
      "",
      "agent-pace: the hub: the hub's access-key file cannot be read\n",
    ]);
    expect(c.requests.map((r) => r.url)).toEqual([
      `${HUB}/agent-pace/v1/hub`,
      `${HUB}/agent-pace/v1/usage/claude`,
    ]);
  });

  test("once an address has answered as a hub, a missing service is a failed reading, not this machine's login", async () => {
    connect();
    claudeClient();
    await c.runPace("claude");
    expect(readFileSync(join(c.state, "claude-pool-hub"), "utf8")).toBe(HUB);
    c.hubFetch = async () => new Response("Bad Gateway", { status: 502 });
    expect(await c.runPace("claude")).toEqual([
      "",
      `agent-pace: the hub at ${HUB} answered without its agent-pace service (HTTP 502); ` +
        `if it no longer runs one, remove ${join(c.state, "claude-pool-hub")}\n`,
    ]);
    c.hubFetch = async () => {
      throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
    };
    expect((await c.runPace("claude"))[1]).toBe(
      // The errno is the platform's own (61 on macOS, 111 on Linux), as src/claude.ts prints it.
      `agent-pace: <urlopen error [Errno ${constants.errno.ECONNREFUSED}] Connection refused>\n`,
    );
    expect(c.requests.map((r) => r.url)).not.toContain(LOCAL_CLAUDE_USAGE_URL);
  });

  test("an address that never answered as a hub and cannot be reached reads this machine as before", async () => {
    claudeClient(); // a local router or a gateway that is not running
    c.hubFetch = async () => {
      throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
    };
    const [out, err] = await c.runPace("claude");
    expect([err, out.split(" (")[0]]).toEqual(["", "12:25 claude: 5h 6% ? 1.17h left"]);
    expect(c.requests.map((r) => r.url)).toEqual([`${HUB}/agent-pace/v1/hub`, LOCAL_CLAUDE_USAGE_URL]);
  });

  test("--json's hub keys come in a fixed order", async () => {
    connect();
    codexClient();
    const [out] = await c.runPace("codex", "--json");
    const hub = out.slice(out.indexOf('"hub": '));
    expect(hub).toStartWith(
      `"hub": {"url": "${HUB}", "observed_at": "${iso(NOW).replace("Z", "+00:00")}", "accounts_in_pool": 2, ` +
        `"accounts_enabled": 2, "pool_capacity": 3, "accounts": [{"label": "codex 1", "plan": "pro", "weight": null, ` +
        `"capacity": 1, "in_pool": true, "state": "ok", "detail": null, "read_at": "${iso(NOW).replace("Z", "+00:00")}", ` +
        `"cooling_down": false, "cooling_until": null, "cooling_reason": null, "held_until": null, ` +
        `"windows": [{"window": "5h", "used": 30.0, `,
    );
  });
});
