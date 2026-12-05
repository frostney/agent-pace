// Parsing and classification for `agent-pace resume`: error categories, reset times
// (hub 429 durations, session clock times, weekly dates, ISO timestamps), sign-in URL
// extraction, and audit markers for auto-resumed threads.

import { parseIso } from "./time-format.ts";

export type ResumeCategory =
  | "rate_limit"
  | "network"
  | "client_version"
  | "oauth_expired"
  | "max_output_tokens"
  | "non_retryable";

export type ResetKind = "iso" | "duration" | "clock" | "date";

export interface ParsedReset {
  readonly resetAt: number;
  readonly kind: ResetKind;
}

export const RESUME_MARKER_PREFIX = "[agent-pace:auto-resume";

export function formatResumeMessage(category: ResumeCategory, entryId: string): string {
  return `${RESUME_MARKER_PREFIX} reason=${category} id=${entryId}] Continue where you left off.`;
}

export function isAutoResumeMessage(text: string): boolean {
  return text.trimStart().startsWith(RESUME_MARKER_PREFIX);
}

const CLIENT_VERSION_RE =
  /\b(?:version_too_old|claude\s+update|update\s+claude(?:\s+code)?|upgrade\s+claude(?:\s+code)?|version\b[^.\n]{0,80}\b(?:too\s+old|no\s+longer\s+supported|unsupported|required|outdated)|outdated\s+(?:client|cli|version)|minimum\s+(?:required\s+)?version)\b/i;

const OAUTH_EXPIRED_RE =
  /\b(?:authentication_failed|authentication_error|oauth_org_not_allowed|account_on_hold|verification_required|cloud_credential_error|auth_error|session_stale_relogin|oauth\s+token\b[^.\n]{0,40}\bexpired|token\s+(?:has\s+)?expired|invalid_grant|re-?authenticate|login\s+required|not\s+signed\s+in|unauthorized|http\s+401)\b/i;

const NON_RETRYABLE_RE =
  /\b(?:cyberPolicy|flagged\s+for\s+possible\s+cybersecurity\s+risk|model_not_found|invalid_request_error|invalid_request|prompt\s+is\s+too\s+long|context\s+length\s+exceeded|request_too_large|permission_error|policy_blocked)\b/i;

const RATE_LIMIT_RE =
  /\b(?:rate_limit|rate_limit_error|usage_limit|billing_error|overloaded|overloaded_error|api_error_429|xunavailable|too\s+many\s+requests|hit\s+your\s+limit|usage\s+limit|spend\s+limit|quota\s+(?:limit|exceeded)|no\s+capacity\s+available|capacity\s+exhausted|http\s+429|http\s+529|\b429\b|\b529\b)\b/i;

const NETWORK_RE =
  /\b(?:server_error|transport_error|timeout_error|econnrefused|econnreset|etimedout|enotfound|eai_again|epipe|connection\s+(?:refused|reset|failed|closed|lost)|network\s+error|fetch\s+failed|socket\s+hang\s+up|responseStreamDisconnected|process_exited_nonzero|stopped\s+this\s+turn\s+because\s+of\s+an\s+error|api_error|internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|http\s+50[0234]|\b50[0234]\b)\b/i;

/**
 * Maps a hook error name, failure code, details, and last assistant message to a resume category.
 */
export function classifyFailure(input: {
  readonly error?: string | null;
  readonly code?: string | null;
  readonly details?: string | null;
  readonly message?: string | null;
  readonly failureClass?: string | null;
}): ResumeCategory {
  const err = (input.error ?? "").trim().toLowerCase();
  const code = (input.code ?? "").trim();
  const cls = (input.failureClass ?? "").trim().toLowerCase();
  const combined = [input.error, input.code, input.failureClass, input.details, input.message]
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .join("\n");

  // Client version errors often arrive wrapped as invalid_request or unknown.
  if (CLIENT_VERSION_RE.test(combined)) {
    return "client_version";
  }

  // OAuth / authentication failures must never auto-retry blindly.
  if (
    err === "authentication_failed" ||
    err === "oauth_org_not_allowed" ||
    err === "account_on_hold" ||
    err === "verification_required" ||
    err === "cloud_credential_error" ||
    cls === "auth_error" ||
    OAUTH_EXPIRED_RE.test(combined)
  ) {
    return "oauth_expired";
  }

  // Explicitly non-retryable failures (content filter, invalid request, missing model).
  if (
    err === "invalid_request" ||
    err === "model_not_found" ||
    code === "cyberPolicy" ||
    NON_RETRYABLE_RE.test(combined)
  ) {
    return "non_retryable";
  }

  if (err === "max_output_tokens") {
    return "max_output_tokens";
  }

  if (
    err === "rate_limit" ||
    err === "billing_error" ||
    err === "overloaded" ||
    cls === "usage_limit" ||
    RATE_LIMIT_RE.test(combined)
  ) {
    return "rate_limit";
  }

  if (
    err === "server_error" ||
    cls === "transport_error" ||
    cls === "provider_error" ||
    NETWORK_RE.test(combined)
  ) {
    return "network";
  }

  if (err === "unknown" && combined.trim().length > 0) {
    return "network";
  }

  return "non_retryable";
}

const URL_RE = /https:\/\/[^\s<>"'`]+/gi;

/** Extracts the first https sign-in URL from error details, stripping trailing punctuation. */
export function extractSignInUrl(text: string | null | undefined): string | null {
  if (!text) {
    return null;
  }
  const matches = text.match(URL_RE);
  if (!matches) {
    return null;
  }
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)}\]]+$/, "");
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === "https:") {
        return parsed.toString();
      }
    } catch {
      // skip malformed URL
    }
  }
  return null;
}

/** Replaces https URLs in details text with a placeholder so sign-in links never leak to stdout. */
export function redactUrls(text: string | null): string | null {
  if (text === null) {
    return null;
  }
  return text.replace(URL_RE, "<redacted-url>");
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const TZ_ALIASES: Readonly<Record<string, string>> = {
  UTC: "UTC",
  GMT: "UTC",
  Z: "UTC",
  CET: "Europe/Berlin",
  CEST: "Europe/Berlin",
  EST: "America/New_York",
  EDT: "America/New_York",
  CST: "America/Chicago",
  CDT: "America/Chicago",
  MST: "America/Denver",
  MDT: "America/Denver",
  PST: "America/Los_Angeles",
  PDT: "America/Los_Angeles",
  BST: "Europe/London",
  IST: "Asia/Kolkata",
  JST: "Asia/Tokyo",
};

function normalizeTimeZone(raw: string | undefined, fallback: string | undefined): string | undefined {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw
    .trim()
    .replace(/^\(|\)$/g, "")
    .trim();
  if (!trimmed) {
    return fallback;
  }
  const aliased = TZ_ALIASES[trimmed.toUpperCase()] ?? trimmed;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: aliased }).format(0);
    return aliased;
  } catch {
    return fallback;
  }
}

interface WallParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function wallPartsInZone(epochSeconds: number, timeZone: string | undefined): WallParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(Math.floor(epochSeconds * 1000)))) {
    if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year ?? 1970,
    month: map.month ?? 1,
    day: map.day ?? 1,
    hour: map.hour ?? 0,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month === 2 ? (leap ? 29 : 28) : ([31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 31);
}

/**
 * Converts a wall-clock date/time in an IANA timezone to unix seconds via fixed-point offset refinement.
 */
function zonedWallToEpoch(parts: WallParts, timeZone: string | undefined): number | null {
  if (
    parts.month < 1 ||
    parts.month > 12 ||
    parts.day < 1 ||
    parts.day > daysInMonth(parts.year, parts.month) ||
    parts.hour < 0 ||
    parts.hour > 23 ||
    parts.minute < 0 ||
    parts.minute > 59 ||
    parts.second < 0 ||
    parts.second > 59
  ) {
    return null;
  }
  const targetUtc =
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) / 1000;
  if (timeZone === "UTC") {
    return targetUtc;
  }
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const shown = wallPartsInZone(guess, timeZone);
    const shownUtc =
      Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute, shown.second) / 1000;
    const diff = targetUtc - shownUtc;
    if (diff === 0) {
      return guess;
    }
    guess += diff;
  }
  return guess;
}

function addOneCalendarDay(
  year: number,
  month: number,
  day: number,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
} {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

function parseClockFields(
  hourRaw: string,
  minuteRaw: string | undefined,
  ampmRaw: string | undefined,
): { readonly hour: number; readonly minute: number } | null {
  let hour = Number(hourRaw);
  const minute = minuteRaw === undefined ? 0 : Number(minuteRaw);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (ampmRaw) {
    if (hour < 1 || hour > 12) {
      return null;
    }
    const lower = ampmRaw.toLowerCase();
    if (lower === "am") {
      hour = hour === 12 ? 0 : hour;
    } else if (lower === "pm") {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

const ISO_EMBEDDED_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))\b/;
const ISO_DATE_ONLY_RE = /\b(?:resets?|until|after|on)\s+(\d{4}-\d{2}-\d{2})\b/i;

// Hub 429 durations: "Retry-After: 120", "try again in 3m 20s", "resets in 2h 15m", "cooldown 45s"
const DURATION_CONTEXT_RE =
  /\b(?:retry[- ]after|try\s+again\s+in|resets?\s+in|wait(?:\s+for)?|cooldown(?:\s+for|\s+of)?|available\s+in|back\s+in|in)\s*:?\s*((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?:\s*,?\s*(?:and\s+)?|\s*)?)+|\d+(?=\s*(?:[,.;)\n]|$)))/gi;
const DURATION_UNIT_RE = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;

function parseDurationSeconds(snippet: string): number | null {
  const trimmed = snippet.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return secs > 0 ? secs : null;
  }
  let total = 0;
  let matched = false;
  DURATION_UNIT_RE.lastIndex = 0;
  for (let m = DURATION_UNIT_RE.exec(trimmed); m !== null; m = DURATION_UNIT_RE.exec(trimmed)) {
    const amount = Number(m[1]);
    const unit = (m[2] ?? "").toLowerCase();
    if (!Number.isFinite(amount) || amount < 0) {
      continue;
    }
    matched = true;
    if (unit.startsWith("d")) {
      total += amount * 86400;
    } else if (unit.startsWith("h")) {
      total += amount * 3600;
    } else if (unit.startsWith("m")) {
      total += amount * 60;
    } else if (unit.startsWith("s")) {
      total += amount;
    }
  }
  return matched && total > 0 ? total : null;
}

const MONTH_NAMES =
  "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
const TZ_TOKEN =
  "(?:\\(([A-Za-z_]+\\/[A-Za-z0-9_+\\-]+(?:\\/[A-Za-z0-9_+\\-]+)?|UTC|GMT|[A-Z]{2,5})\\)|\\b(UTC|GMT|[A-Z]{2,5}|[A-Za-z_]+\\/[A-Za-z0-9_+\\-]+)\\b)";

// Date formats:
//   "resets Dec 10, 2pm (UTC)"
//   "resets Dec 10 at 10:03am (UTC)"
//   "resets Dec 10, 2026 14:00 UTC"
//   "resets Aug 8"
//   "resets Thu, Dec 10, 2026"
const DATE_MONTH_FIRST_RE = new RegExp(
  `\\b(?:resets?|until|after)\\s+(?:(?:at|on)\\s+)?(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s+)?(${MONTH_NAMES})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?(?:(?:,?\\s*(?:at\\s+)?|\\s+at\\s+)(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?)?(?:\\s*${TZ_TOKEN})?`,
  "i",
);

// Day-first dates: "resets 10 Dec 14:00 UTC", "resets 10 Dec, 2pm (UTC)", "resets 10 Dec"
const DATE_DAY_FIRST_RE = new RegExp(
  `\\b(?:resets?|until|after)\\s+(?:(?:at|on)\\s+)?(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES})(?:,?\\s*(\\d{4}))?(?:(?:,?\\s*(?:at\\s+)?|\\s+at\\s+)(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?)?(?:\\s*${TZ_TOKEN})?`,
  "i",
);

// Session clock time: "resets 5pm (UTC)", "resets 3:30pm (Europe/Berlin)", "resets at 14:00 UTC", "resets 05:00"
const CLOCK_RE = new RegExp(
  `\\b(?:resets?|until|after)\\s+(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)?(?:\\s*${TZ_TOKEN})?`,
  "i",
);

function resolveDateMatch(
  monthName: string,
  dayRaw: string,
  yearRaw: string | undefined,
  hourRaw: string | undefined,
  minuteRaw: string | undefined,
  ampmRaw: string | undefined,
  tzRaw: string | undefined,
  observedAt: number,
  defaultTimeZone: string | undefined,
): ParsedReset | null {
  const month = MONTHS[monthName.toLowerCase()];
  const day = Number(dayRaw);
  if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) {
    return null;
  }
  const tz = normalizeTimeZone(tzRaw, defaultTimeZone ?? "UTC");
  const nowParts = wallPartsInZone(observedAt, tz);
  let year = yearRaw ? Number(yearRaw) : nowParts.year;

  let hour = 0;
  let minute = 0;
  if (hourRaw !== undefined) {
    // Reject bare numbers with neither ":" nor am/pm (avoid matching a year or stray number).
    if (minuteRaw === undefined && ampmRaw === undefined) {
      return null;
    }
    const clock = parseClockFields(hourRaw, minuteRaw, ampmRaw);
    if (clock === null) {
      return null;
    }
    hour = clock.hour;
    minute = clock.minute;
  }

  let epoch = zonedWallToEpoch({ year, month, day, hour, minute, second: 0 }, tz);
  if (epoch === null) {
    return null;
  }
  if (!yearRaw && epoch < observedAt - 12 * 3600) {
    year += 1;
    epoch = zonedWallToEpoch({ year, month, day, hour, minute, second: 0 }, tz);
    if (epoch === null) {
      return null;
    }
  }
  return { resetAt: epoch, kind: "date" };
}

/**
 * Parses a reset timestamp from error text or an explicit reset string.
 * Supports:
 * - ISO 8601 timestamps (and explicit unix epoch seconds when `allowBareEpoch` is true)
 * - Durations (hub 429s / Retry-After: "Retry-After: 120", "try again in 3m 20s", "resets in 2h 15m")
 * - Weekly dates ("resets Dec 10, 2pm (UTC)", "resets Aug 8", "resets 10 Dec 14:00 UTC", "resets 2026-12-10")
 * - Session clock times ("resets 5pm (UTC)", "resets 3:30pm (Europe/Berlin)", "resets at 14:00 UTC")
 */
export function parseResetTime(
  text: string | null | undefined,
  observedAt: number,
  defaultTimeZone: string | undefined,
  options: { readonly allowBareEpoch?: boolean } = {},
): ParsedReset | null {
  if (!text) {
    return null;
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Bare unix epoch seconds (when explicitly passed via --reset-at)
  if (options.allowBareEpoch && /^\d{9,13}(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) {
      return { resetAt: n > 1e12 ? n / 1000 : n, kind: "iso" };
    }
  }

  // 2. Embedded or full ISO 8601 timestamp with time and offset/Z
  const isoMatch = ISO_EMBEDDED_RE.exec(trimmed);
  if (isoMatch?.[1]) {
    try {
      return { resetAt: parseIso(isoMatch[1]), kind: "iso" };
    } catch {
      // fall through
    }
  }

  // 3. Bare duration (when passed directly via --reset-at, e.g. "45s" or "2m 30s")
  if (options.allowBareEpoch) {
    const bareDur = parseDurationSeconds(trimmed);
    if (bareDur !== null && /[a-zA-Z]/.test(trimmed)) {
      return { resetAt: observedAt + bareDur, kind: "duration" };
    }
  }

  // 4. Contextual durations (hub 429s, Retry-After, "try again in 3m 20s", "resets in 2h 15m")
  DURATION_CONTEXT_RE.lastIndex = 0;
  for (let m = DURATION_CONTEXT_RE.exec(trimmed); m !== null; m = DURATION_CONTEXT_RE.exec(trimmed)) {
    const raw = m[1];
    if (!raw) {
      continue;
    }
    const secs = parseDurationSeconds(raw);
    if (secs !== null) {
      return { resetAt: observedAt + secs, kind: "duration" };
    }
  }

  // 5. Weekly dates (check before clock time because "resets Dec 10, 2pm" contains a clock time too)
  const monthFirst = DATE_MONTH_FIRST_RE.exec(trimmed);
  if (monthFirst?.[1] && monthFirst[2]) {
    const parsed = resolveDateMatch(
      monthFirst[1],
      monthFirst[2],
      monthFirst[3],
      monthFirst[4],
      monthFirst[5],
      monthFirst[6],
      monthFirst[7] ?? monthFirst[8],
      observedAt,
      defaultTimeZone,
    );
    if (parsed !== null) {
      return parsed;
    }
  }

  const dayFirst = DATE_DAY_FIRST_RE.exec(trimmed);
  if (dayFirst?.[1] && dayFirst[2]) {
    const parsed = resolveDateMatch(
      dayFirst[2],
      dayFirst[1],
      dayFirst[3],
      dayFirst[4],
      dayFirst[5],
      dayFirst[6],
      dayFirst[7] ?? dayFirst[8],
      observedAt,
      defaultTimeZone,
    );
    if (parsed !== null) {
      return parsed;
    }
  }

  const isoDateOnly = ISO_DATE_ONLY_RE.exec(trimmed);
  if (isoDateOnly?.[1]) {
    const [y, mo, d] = isoDateOnly[1].split("-").map(Number);
    if (y !== undefined && mo !== undefined && d !== undefined) {
      const tz = defaultTimeZone ?? "UTC";
      const epoch = zonedWallToEpoch({ year: y, month: mo, day: d, hour: 0, minute: 0, second: 0 }, tz);
      if (epoch !== null) {
        return { resetAt: epoch, kind: "date" };
      }
    }
  }

  // 6. Session clock times ("resets 5pm (UTC)", "resets 3:30pm (Europe/Berlin)", "resets at 14:00 UTC")
  const clockMatch = CLOCK_RE.exec(trimmed);
  if (clockMatch?.[1]) {
    const hasMinute = clockMatch[2] !== undefined;
    const hasAmPm = clockMatch[3] !== undefined;
    if (hasMinute || hasAmPm) {
      const clock = parseClockFields(clockMatch[1], clockMatch[2], clockMatch[3]);
      if (clock !== null) {
        const tz = normalizeTimeZone(clockMatch[4] ?? clockMatch[5], defaultTimeZone);
        const nowParts = wallPartsInZone(observedAt, tz);
        let epoch = zonedWallToEpoch(
          {
            year: nowParts.year,
            month: nowParts.month,
            day: nowParts.day,
            hour: clock.hour,
            minute: clock.minute,
            second: 0,
          },
          tz,
        );
        if (epoch !== null && epoch <= observedAt) {
          const nextDay = addOneCalendarDay(nowParts.year, nowParts.month, nowParts.day);
          epoch = zonedWallToEpoch(
            {
              year: nextDay.year,
              month: nextDay.month,
              day: nextDay.day,
              hour: clock.hour,
              minute: clock.minute,
              second: 0,
            },
            tz,
          );
        }
        if (epoch !== null) {
          return { resetAt: epoch, kind: "clock" };
        }
      }
    }
  }

  return null;
}

/** Exponential backoff in seconds for transient network / server / update retries. */
export function backoffSeconds(attempt: number, baseSeconds = 30, capSeconds = 900): number {
  const power = Math.max(0, Math.min(attempt - 1, 10));
  return Math.min(capSeconds, baseSeconds * 2 ** power);
}
