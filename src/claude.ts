import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { ExitError, NetworkError, RateLimited } from "./errors.ts";
import { claudeHome, commandLine, type Host, homeDirectory } from "./host.ts";
import {
  get,
  isPythonInt,
  isRecord,
  items,
  type Json,
  numericValue,
  parseJson,
  toFloat,
  truthy,
} from "./python-json.ts";
import { parseIso } from "./time-format.ts";
import type { Banked, Credit, Reading, UsageCredits, UsageWindow } from "./usage.ts";

// Without skip_spend=1 the answer carries extra_usage, the usage credits.
export const USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
/** The prepaid usage-credit balance of an organization, as Claude Code's /usage-credits reads it. */
export const PREPAID_URL = "https://api.anthropic.com/api/oauth/organizations/{org}/prepaid/credits";
/** The Claude Code version to claim when `claude --version` cannot be read. */
export const CLAUDE_CLI_FALLBACK = "2.1.304";

const decoder = new TextDecoder();

function run(command: string, args: string[], host: Host): string | null {
  const line = commandLine(command, args, host);
  if (line === null) {
    return null;
  }
  const result = Bun.spawnSync(line.cmd, {
    ...line.options,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  return result.exitedDueToTimeout ? null : decoder.decode(result.stdout);
}

export function claudeToken(host: Host): string {
  const fromEnv = host.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (fromEnv) {
    return fromEnv;
  }
  let raw: string | null = null;
  if (host.platform === "darwin") {
    try {
      const args = ["find-generic-password", "-s", "Claude Code-credentials", "-w"];
      raw = run("security", args, host)?.trim() || null;
    } catch {
      raw = null;
    }
  }
  if (raw === null) {
    try {
      raw = readFileSync(join(claudeHome(host.env), ".credentials.json"), "utf8");
    } catch {
      throw new ExitError(
        "agent-pace: no Claude Code login found (log in with `claude`, or set CLAUDE_CODE_OAUTH_TOKEN)",
      );
    }
  }
  try {
    const token = get(get(JSON.parse(raw), "claudeAiOauth"), "accessToken");
    if (typeof token === "string") {
      return token;
    }
  } catch {
    // reported below
  }
  throw new ExitError("agent-pace: could not read the Claude Code credentials");
}

/** The installed Claude Code version, remembered for a day so `claude --version` does not run on every reading. */
export function claudeCliVersion(state: string, host: Host): string {
  const path = join(state, "claude-cli-version");
  try {
    if (Math.abs(host.now() - statSync(path).mtimeMs / 1000) < 86400) {
      const cached = readFileSync(path, "utf8").trim();
      if (cached) {
        return cached;
      }
    }
  } catch {
    // not remembered
  }
  let found: string | null = null;
  try {
    found = /\d+\.\d+\.\d+/.exec(run("claude", ["--version"], host) ?? "")?.[0] ?? null;
  } catch {
    found = null;
  }
  if (found !== null) {
    try {
      mkdirSync(state, { recursive: true });
      writeFileSync(path, found);
    } catch {
      // remembered next time, perhaps
    }
  }
  return found ?? CLAUDE_CLI_FALLBACK;
}

/** The Claude windows agent-pace paces: the usage response's key, the name, the length. */
export const CLAUDE_WINDOWS = [
  { key: "five_hour", name: "5h", lengthS: 5 * 3600 },
  { key: "seven_day", name: "7d", lengthS: 7 * 86400 },
] as const;

/**
 * The keys Claude names a model's own weekly window by in a reset grant's `clears`, and the
 * model each is for, as Claude Code labels them ("Fable limit" for seven_day_overage_included).
 */
export const CLAUDE_MODEL_KEYS = [{ key: "seven_day_overage_included", model: "Fable" }] as const;

/** The exact grant Claude marks usable now, for the hub's management-key reset check. */
export function claudeResetGrant(
  data: unknown,
  now: number,
): { id: string; expires_at: number | null; clears: string[] } | null {
  const block = get(data, "cedar_ember");
  if (!isRecord(block) || block.eligible !== true || !Array.isArray(block.grants)) {
    return null;
  }
  const next = block.grants.find((grant) => isRecord(grant) && grant.id === block.next_grant_id);
  const usable = usableGrant(next, now);
  if (usable === null || !isRecord(next)) {
    return null;
  }
  const listed = Array.isArray(next.clears) && next.clears.length > 0 ? next.clears : null;
  const clears = listed ? windowNames(listed) : next.type === "session" ? ["5h"] : ["5h", "7d"];
  return clears.length > 0 ? { ...usable, clears } : null;
}

/** The shared windows a grant's `clears` keys name, in agent-pace's names and order ("5h", "7d"). */
function windowNames(keys: readonly unknown[]): string[] {
  return CLAUDE_WINDOWS.filter((window) => keys.includes(window.key)).map((window) => window.name);
}

/**
 * The kinds Claude Code's /limit-reset groups banked resets into, in the order it offers them:
 * a 5-hour, weekly, Fable or full reset.
 */
export const CLAUDE_RESET_KINDS = ["session", "weekly", "fable", "full"] as const;
export type ClaudeResetKind = (typeof CLAUDE_RESET_KINDS)[number];

/** A grant's kind as Claude Code tells it: one that gives back weekly use is a Fable reset. */
function grantKind(grant: Record<string, unknown>): ClaudeResetKind {
  if (grant.gives_back_weekly === true) {
    return "fable";
  }
  if (grant.type === "session" || grant.type === "weekly" || grant.type === "full") {
    return grant.type;
  }
  const clears = Array.isArray(grant.clears) ? grant.clears : [];
  const session = clears.includes("five_hour");
  const other = clears.some((key) => key !== "five_hour");
  return session && !other ? "session" : other && !session ? "weekly" : "full";
}

/**
 * The windows a grant clears, in agent-pace's names: "5h", "7d", and a model's own week by the
 * model's name ("Fable"). A grant that lists none clears what its type says; one that lists only
 * windows agent-pace does not know clears none it can name (empty).
 */
function grantClears(grant: Record<string, unknown>): string[] {
  if (!Array.isArray(grant.clears) || grant.clears.length === 0) {
    return grant.type === "session" ? ["5h"] : ["5h", "7d"];
  }
  const listed = grant.clears;
  return [
    ...windowNames(listed),
    ...CLAUDE_MODEL_KEYS.filter((m) => listed.includes(m.key)).map((m) => m.model),
  ];
}

/** The order `clears` names windows in: the shared ones, then the models' own. */
const CLEARS_ORDER: readonly string[] = [
  ...CLAUDE_WINDOWS.map((w) => w.name),
  ...CLAUDE_MODEL_KEYS.map((m) => m.model),
];

/** A reset Claude marks usable now: what the hub's reset check names and a claim spends. */
export interface ClaudeGrant {
  readonly id: string;
  readonly expires_at: number | null;
  readonly clears: string[];
}

/** The grant as a claim may name it, if Claude marks it usable now and it has not expired. */
function usableGrant(grant: unknown, now: number): { id: string; expires_at: number | null } | null {
  const resetsLeft = isRecord(grant) ? amountOf(grant.resets_left) : null;
  if (
    !isRecord(grant) ||
    typeof grant.id !== "string" ||
    !/^[a-z0-9_-]{1,40}$/.test(grant.id) ||
    resetsLeft === null ||
    !Number.isInteger(resetsLeft) ||
    resetsLeft <= 0 ||
    grant.paused === true ||
    grant.usable_now !== true
  ) {
    return null;
  }
  let expiresAt: number | null = null;
  if (grant.ends_at != null) {
    if (
      typeof grant.ends_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(grant.ends_at)
    ) {
      return null;
    }
    expiresAt = Date.parse(grant.ends_at) / 1000;
    if (!(expiresAt > now)) {
      return null;
    }
  }
  return { id: grant.id, expires_at: expiresAt };
}

/** One kind of banked reset on a Claude account. */
export interface ClaudeResetGroup {
  readonly kind: ClaudeResetKind;
  /** The resets left on its grants. */
  readonly count: number;
  /** The grant a reset of this kind spends now (the first one Claude marks usable); null when none is. */
  readonly next: ClaudeGrant | null;
  /** When its first grant to expire does; null when none expires. */
  readonly expiresAt: number | null;
  /** The windows its resets clear, as `clears` names them. */
  readonly clears: string[];
  /** Its resets give back to the shared week what the model used (a Fable reset). */
  readonly givesBackWeekly: boolean;
}

/**
 * The banked resets by kind, as Claude Code's /limit-reset offers them: grants not paused with
 * resets left or usable now, grouped by kind, each kind spending its first grant Claude marks
 * usable. Null when the response has no cedar_ember block.
 */
export function claudeResetGroups(data: unknown, now: number): ClaudeResetGroup[] | null {
  const block = get(data, "cedar_ember");
  if (!isRecord(block) || unknownResets(block)) {
    return null;
  }
  if (noResets(block)) {
    return [];
  }
  type Group = {
    count: number;
    next: ClaudeGrant | null;
    expiresAt: number | null;
    clears: Set<string>;
    givesBackWeekly: boolean;
  };
  const groups = new Map<ClaudeResetKind, Group>();
  for (const g of Array.isArray(block.grants) ? block.grants : []) {
    // counted as banked counts them: a whole number of resets left, not paused
    const left = isRecord(g) && isPythonInt(g.resets_left) ? Math.max(0, Number(g.resets_left)) : 0;
    if (!isRecord(g) || truthy(g.paused) || !(left > 0 || g.usable_now === true)) {
      continue;
    }
    const clears = grantClears(g);
    if (clears.length === 0) {
      continue; // it clears no window agent-pace can name, so it is not offered
    }
    const kind = grantKind(g);
    const group: Group = groups.get(kind) ?? {
      count: 0,
      next: null,
      expiresAt: null,
      clears: new Set<string>(),
      givesBackWeekly: false,
    };
    groups.set(kind, group);
    group.count += left;
    for (const name of clears) {
      group.clears.add(name);
    }
    group.givesBackWeekly ||= g.gives_back_weekly === true;
    const ends = isoSeconds(g.ends_at);
    if (ends !== null && ends > now && (group.expiresAt === null || ends < group.expiresAt)) {
      group.expiresAt = ends;
    }
    const usable = group.next === null && block.eligible === true ? usableGrant(g, now) : null;
    if (usable !== null) {
      group.next = { ...usable, clears };
    }
  }
  return CLAUDE_RESET_KINDS.flatMap((kind) => {
    const group = groups.get(kind);
    return group
      ? [
          {
            kind,
            count: group.count,
            next: group.next,
            expiresAt: group.expiresAt,
            clears: CLEARS_ORDER.filter((name) => group.clears.has(name)),
            givesBackWeekly: group.givesBackWeekly,
          },
        ]
      : [];
  });
}

/**
 * Banked Claude resets (what /limit-reset claims) from the usage response's cedar_ember
 * block. A grant with resets left that is not paused is banked; ends_at is when it expires.
 * banked is null when it cannot be known.
 */
export function claudeBanked(data: unknown): { banked: Banked | null; note: string | null } {
  const block = get(data, "cedar_ember");
  if (!isRecord(block)) {
    return { banked: null, note: null }; // not reported for this login
  }
  if (unknownResets(block)) {
    // the server did not take us for Claude Code
    return {
      banked: null,
      note: `Claude banked resets unknown (the usage endpoint says ${get(block, "ineligible_reason")})`,
    };
  }
  if (noResets(block)) {
    return { banked: { count: 0, credits: [] }, note: null };
  }
  const credits = grantCredits(block, (g) => {
    if (truthy(get(g, "clears"))) {
      const names = windowNames(items(get(g, "clears")));
      // null when it clears nothing agent-pace paces
      return names.length === 0 ? null : names;
    }
    // fall back to the grant type: a session reset only clears the 5h window
    return get(g, "type") === "session" ? ["5h"] : ["5h", "7d"];
  });
  return { banked: { count: credits.length, credits }, note: null };
}

/**
 * One credit per reset left on each banked grant in a cedar_ember block (resets left, not
 * paused) that `clearsOf` names windows for; `clearsOf` answers null to leave a grant out.
 */
function grantCredits(
  block: Record<string, unknown>,
  clearsOf: (grant: Record<string, unknown>) => string[] | null,
): Credit[] {
  const credits: Credit[] = [];
  const grants = get(block, "grants");
  for (const g of truthy(grants) ? items(grants) : []) {
    const left = isRecord(g) ? get(g, "resets_left") : null;
    if (!isRecord(g) || truthy(get(g, "paused")) || !isPythonInt(left)) {
      continue;
    }
    const clears = clearsOf(g);
    if (clears === null) {
      continue;
    }
    let ends: number | null = null;
    const endsAt = get(g, "ends_at");
    if (truthy(endsAt)) {
      try {
        if (typeof endsAt === "string") {
          ends = parseIso(endsAt.replaceAll("Z", "+00:00"));
        }
      } catch {
        ends = null;
      }
    }
    // decoded from JSON, so it is JSON
    const title = get(g, "label") as Json;
    for (let i = 0; i < Math.max(0, Number(left)); i++) {
      credits.push({ expiresAt: ends, title, clears });
    }
  }
  return credits;
}

/** Whether the usage response's model name (such as "Fable" or "Fable 5.1") is this model. */
function isModel(displayName: string, model: string): boolean {
  const name = displayName.trim().toLowerCase();
  const wanted = model.toLowerCase();
  return name === wanted || name.startsWith(`${wanted} `);
}

/** A model's own weekly limit on a Claude account, beside the windows every model shares. */
export interface ModelUsage {
  /** The model as the usage response names it, such as "Fable". */
  readonly model: string;
  /** Its weekly window, named "7d"; null when the response gives no use or no reset time. */
  readonly window: UsageWindow | null;
  /**
   * The banked resets that clear its window, each naming every window it clears ("5h", "7d",
   * and the model's name); null when they cannot be known.
   */
  readonly banked: Banked | null;
}

const MODEL_WINDOW_S = CLAUDE_WINDOWS[1].lengthS;

/** Whether the cedar_ember block says the server did not take the client for Claude Code, so its resets are unknown. */
function unknownResets(block: Record<string, unknown>): boolean {
  const reason = get(block, "ineligible_reason");
  return get(block, "eligible") === false && (reason === "surface" || reason === "cli_version");
}

/** An ISO time as unix seconds; null when it is not one. */
function isoSeconds(value: unknown): number | null {
  if (typeof value !== "string" || !value) {
    return null;
  }
  try {
    return parseIso(value.replaceAll("Z", "+00:00"));
  } catch {
    return null;
  }
}

/** Whether the cedar_ember block says the plan gets no banked resets at all. */
function noResets(block: Record<string, unknown>): boolean {
  const reason = get(block, "ineligible_reason");
  return (
    get(block, "eligible") === false && (reason === "tier" || reason === "tenure" || reason === "mobile")
  );
}

/** A reset time as the usage response's limits give it: an ISO time or unix seconds. */
function limitResetsAt(value: unknown): number | null {
  const seconds = typeof value === "string" ? null : amountOf(value);
  if (seconds !== null) {
    // unix seconds; milliseconds or a time before 2001 is not one
    return Number.isFinite(seconds) && seconds > 1e9 && seconds < 1e11 ? seconds : null;
  }
  return isoSeconds(value);
}

/**
 * The models with a weekly limit of their own, from the usage response's `limits` list (its
 * `weekly_scoped` entries), with the banked resets that clear each. Claude Code's /usage shows
 * the same entries as "Current week (<model>)". An entry it cannot read is left out, so the
 * windows every model shares are read as before.
 */
export function claudeModels(data: unknown, now: number): ModelUsage[] {
  const limits = get(data, "limits");
  if (!Array.isArray(limits)) {
    return [];
  }
  const shared = claudeBanked(data).banked;
  const block = get(data, "cedar_ember");
  const models: ModelUsage[] = [];
  for (const entry of limits) {
    if (!isRecord(entry) || entry.kind !== "weekly_scoped") {
      continue;
    }
    const scope = entry.scope;
    const named = isRecord(scope) && isRecord(scope.model) ? scope.model.display_name : null;
    const model = typeof named === "string" ? named.trim() : "";
    if (!model || model.length > 64 || models.some((m) => m.model === model)) {
      continue;
    }
    const used = amountOf(entry.percent);
    const resetsAt = limitResetsAt(entry.resets_at);
    const window: UsageWindow | null =
      used === null || resetsAt === null
        ? null
        : { name: "7d", used, lengthS: MODEL_WINDOW_S, observedAt: now, resetsAt };
    const known = CLAUDE_MODEL_KEYS.find((k) => isModel(model, k.model));
    let banked: Banked | null = null;
    if (shared !== null && known !== undefined && isRecord(block)) {
      // known, as for the shared windows; a plan that gets no resets has none here either
      const credits = noResets(block)
        ? []
        : grantCredits(block, (g) => {
            const listed = truthy(get(g, "clears")) ? items(get(g, "clears")) : [];
            if (!listed.includes(known.key)) {
              return null; // a grant that does not say it clears this model's window
            }
            return [...windowNames(listed), known.model];
          });
      banked = { count: credits.length, credits };
    }
    models.push({ model, window, banked });
  }
  return models;
}

/** What the usage response's extra_usage block says, in minor units of `currency`. */
interface ExtraUsage {
  readonly enabled: boolean;
  /** The spend limit for the period; null when there is none. */
  readonly cap: number | null;
  readonly used: number;
  readonly currency: string;
  readonly places: number;
}

/** A JSON number as a number (a whole float such as 100.0 included); null for anything else. */
function amountOf(value: unknown): number | null {
  return typeof value === "boolean" ? null : numericValue(value);
}

/** Why extra usage is off when what is off is the credits: none left, or the limit reached. */
const SPENT_REASONS = new Set(["org_level_disabled_until", "org_spend_cap_reached", "out_of_credits"]);

/**
 * The extra usage (usage credits) from the usage response; null when the plan has none to draw
 * on. Turned off because the credits ran out or the spend limit was reached, it is there with
 * nothing left; turned off otherwise, it is not there.
 */
export function claudeExtraUsage(data: unknown): ExtraUsage | null {
  const block = get(data, "extra_usage");
  if (!isRecord(block)) {
    return null;
  }
  const enabled = get(block, "is_enabled") === true;
  if (!enabled && !SPENT_REASONS.has(String(get(block, "disabled_reason")))) {
    return null;
  }
  const used = amountOf(get(block, "used_credits"));
  const limit = get(block, "monthly_limit"); // null: no spend limit
  const cap = limit === null ? null : amountOf(limit);
  const currency = get(block, "currency");
  const places = get(block, "decimal_places");
  if (used === null || (cap === null && limit !== null) || typeof currency !== "string") {
    return null;
  }
  return {
    enabled,
    cap,
    used,
    currency: currency.toUpperCase(),
    places: isPythonInt(places) && Number(places) >= 0 && Number(places) <= 4 ? Number(places) : 2,
  };
}

/** The organization the login belongs to, as Claude Code finds it without asking the server. */
function claudeOrganization(host: Host): string | null {
  const fromEnv = host.env.CLAUDE_CODE_ORGANIZATION_UUID;
  let org: unknown = fromEnv;
  if (!fromEnv) {
    try {
      const config = join(host.env.CLAUDE_CONFIG_DIR || homeDirectory(host.env), ".claude.json");
      org = get(get(JSON.parse(readFileSync(config, "utf8")), "oauthAccount"), "organizationUuid");
    } catch {
      return null;
    }
  }
  // it goes into a URL path
  return typeof org === "string" && /^[0-9a-f-]{8,64}$/i.test(org) ? org : null;
}

/** The prepaid balance in minor units of `currency` (null with auto-reload on); undefined when it cannot be read. */
async function prepaidBalance(
  headers: Record<string, string>,
  currency: string,
  host: Host,
): Promise<number | null | undefined> {
  const org = claudeOrganization(host);
  if (org === null) {
    return undefined;
  }
  try {
    const response = await host.fetch(PREPAID_URL.replace("{org}", org), {
      headers,
      signal: AbortSignal.timeout(5_000), // inside the reading's lock: Claude Code waits as long
    });
    if (response.status !== 200) {
      return undefined;
    }
    const data = parseJson(await response.text());
    const amount = amountOf(get(data, "amount"));
    const unit = get(data, "currency");
    if (amount === null || typeof unit !== "string" || unit.toUpperCase() !== currency) {
      return undefined;
    }
    const reload = get(data, "auto_reload_settings");
    return isRecord(reload) && get(reload, "enabled") === true ? null : amount;
  } catch {
    return undefined; // the windows are read; the credits are unknown
  }
}

/**
 * The usage credits from the extra usage and the prepaid balance: what is left is the room under
 * the spend limit or the balance, whichever is less (Claude Code's own sum), and nothing caps
 * it with no spend limit and auto-reload on. Null when the balance cannot be read.
 */
export function claudeCredits(extra: ExtraUsage, balance: number | null | undefined): UsageCredits | null {
  const scale = 10 ** extra.places;
  const out = { spent: extra.used / scale, unit: extra.currency, places: extra.places };
  if (!extra.enabled) {
    return { left: 0, ...out };
  }
  if (balance === undefined) {
    return null;
  }
  const room = extra.cap === null ? Infinity : extra.cap - extra.used;
  const left = Math.min(room, balance === null ? Infinity : balance);
  return { left: Number.isFinite(left) ? Math.max(0, left) / scale : null, ...out };
}

/** Why fetch failed, as urllib's URLError reason said it where the failure is the same. */
export function fetchFailure(error: unknown, host: Host): string {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (code === "ConnectionRefused") {
    return `[Errno ${constants.errno.ECONNREFUSED}] Connection refused`;
  }
  if (code === "ENOTFOUND") {
    return host.platform === "darwin"
      ? "[Errno 8] nodename nor servname provided, or not known"
      : "[Errno -2] Name or service not known";
  }
  return error instanceof Error ? error.message : String(error);
}

async function usageResponse(
  state: string,
  host: Host,
): Promise<{ data: unknown; headers: Record<string, string> }> {
  // One call gives the windows and the banked resets.
  const headers = claudeUsageHeaders(`Bearer ${claudeToken(host)}`, claudeCliVersion(state, host));
  const signal = AbortSignal.timeout(20_000);
  let response: Response;
  try {
    response = await host.fetch(USAGE_URL, { headers, signal });
  } catch (error) {
    // a server that accepts the connection and does not answer: Python's socket timeout
    throw new NetworkError(signal.aborted ? "timed out" : `<urlopen error ${fetchFailure(error, host)}>`);
  }
  if (response.status === 401) {
    throw new ExitError("agent-pace: Claude token rejected (expired?); run `claude` once to refresh it");
  }
  if (response.status === 429) {
    throw new RateLimited(response.headers.get("retry-after"));
  }
  if (response.status >= 400) {
    throw new NetworkError(`HTTP Error ${response.status}: ${response.statusText}`);
  }
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    throw new NetworkError(
      signal.aborted
        ? "The read operation timed out"
        : error instanceof Error
          ? error.message
          : String(error),
    );
  }
  return { data: parseJson(body), headers };
}

/**
 * The headers the usage endpoint is read with: it only evaluates reset eligibility for the
 * Claude Code surface, so they identify as the installed Claude Code (undocumented, may change).
 */
export function claudeUsageHeaders(authorization: string, cliVersion: string): Record<string, string> {
  return {
    Authorization: authorization,
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": `claude-cli/${cliVersion} (external, cli)`,
    "x-app": "cli",
  };
}

/**
 * The windows a usage response has a limit on, started or not: a window the plan does not
 * limit is null (a plan without a 5-hour limit has `five_hour: null`); one that has not
 * started is there with no `resets_at`.
 */
export function claudeLimits(data: unknown): string[] {
  return CLAUDE_WINDOWS.filter(({ key }) => isRecord(get(data, key))).map(({ name }) => name);
}

/** The windows in a usage response; a window that has not started (no resets_at) is left out. */
export function claudeWindows(data: unknown, now: number): UsageWindow[] {
  const windows: UsageWindow[] = [];
  for (const { key, name, lengthS } of CLAUDE_WINDOWS) {
    const w = get(data, key);
    if (truthy(w) && truthy(get(w, "resets_at"))) {
      const resetsAt = get(w, "resets_at");
      if (typeof resetsAt !== "string") {
        throw new TypeError("resets_at is not a string");
      }
      if (!isRecord(w) || !Object.hasOwn(w, "utilization")) {
        throw new TypeError("utilization is missing");
      }
      windows.push({
        name,
        used: toFloat(get(w, "utilization")),
        lengthS,
        observedAt: now,
        resetsAt: parseIso(resetsAt.replaceAll("Z", "+00:00")),
      });
    }
  }
  return windows;
}

export async function claudeReading(state: string, host: Host): Promise<Reading> {
  const { data, headers } = await usageResponse(state, host);
  const windows = claudeWindows(data, host.now());
  if (windows.length === 0) {
    throw new ExitError("agent-pace: no usage windows for this Claude login (subscription logins only)");
  }
  const { banked, note } = claudeBanked(data);
  const extra = claudeExtraUsage(data);
  // the balance is a second call, made only when there is extra usage to draw on
  const balance = extra?.enabled ? await prepaidBalance(headers, extra.currency, host) : undefined;
  const credits = extra === null ? null : claudeCredits(extra, balance);
  return { windows, banked, note, via: "usage-api", credits };
}
