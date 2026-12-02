import { EVIDENCE_ERROR, EVIDENCE_POINTS, USE_STEP } from "./evidence.ts";
import { CREDITS_LOG, type HistoryRow, logPath, RESET_JITTER_S, read } from "./history.ts";
import { LANE_IDLE_S } from "./lanes.ts";
import { Float, formatFixed, roundTo, roundToInt } from "./python-format.ts";
import { isoOrNull, isoUtc } from "./time-format.ts";
import { fitTokenCost, laneRates, type TokenCost } from "./token-burn.ts";
import type { TokenUse } from "./token-ledger.ts";
import type { Banked, Credit, HistoryKey, LaneReading, UsageCredits, UsageWindow } from "./usage.ts";

export type PlanMode = "fill" | "even";

/** The number a target is, whether Python held it as an int or a float. */
const targetValue = (target: number | Float) => (target instanceof Float ? target.value : target);

export interface PaceOptions {
  readonly target: number;
  readonly band: number;
  readonly plan: PlanMode;
  readonly reserve: number;
  readonly redeemMargin: number;
  /** The hours a new lane is judged over before the next reading. */
  readonly laneHours: number;
  readonly state: string;
}

export type Status = "over" | "under" | "on-target" | "measuring" | "info";
export type BankAction = "fill" | "wait" | "redeem" | "redeem-anyway";

/** How to use the banked resets on one window. */
export interface BankAdvice {
  readonly mode: "expiry" | "reset";
  readonly action: BankAction;
  readonly count: number;
  readonly expiresAt: string | null;
  readonly expiresInH: number | null;
  readonly deadline: string | null;
  readonly hoursToDeadline: number;
  readonly rateNeeded: number | null;
  readonly rateNow: number | null;
  readonly peakRate: number | null;
  readonly creditsWithoutExpiry: number;
  readonly expiryUnlisted: number;
  readonly redeemMarginH: number;
  readonly projectedAtDeadline: number | null;
  /**
   * A hub pool's reset expiring first: whether its account stays short of full by the deadline
   * at the rate now (null without a rate). Only that account has to be filled, and the hub can
   * route the pool's burn to it. Undefined otherwise; not in --json.
   */
  readonly accountShort?: boolean | null;
}

export interface LanePlan {
  activeLanes: number;
  perLaneRate: number | null;
  laneHeadroom: number | null;
  /** How the per-lane burn was found: each lane's own tokens, or the window's burn shared out. */
  laneBasis: "tokens" | "shared" | null;
  /** With the tokens basis, each spending lane's burn (%/h), highest first. */
  laneRates: number[] | null;
  /** The hours the headroom gives each new lane before the next reading; null without headroom. */
  laneHours: number | null;
}

/**
 * The lanes the usage credits support once a window is at its limit, when new work draws on
 * the credits until the full windows reset. Amounts are in the credits' unit.
 */
export interface CreditPlan {
  readonly unit: string;
  readonly places: number;
  /** What is left to spend; null when nothing caps it. */
  readonly left: number | null;
  /** Whether a window is at its limit with no lane headroom, so new work draws on the credits. */
  readonly drawing: boolean;
  /** The hours until the windows at their limit have all reset; null while not drawing. */
  readonly hoursLeft: number | null;
  /** What the running lanes draw (unit/h). */
  readonly ratePerHour: number | null;
  readonly perLaneRate: number | null;
  readonly laneHeadroom: number | null;
  readonly laneHours: number | null;
}

/** One window's assessment; --json reports it field for field. */
export interface WindowAssessment extends LanePlan {
  readonly window: string;
  readonly used: number;
  readonly resetsAt: string;
  readonly hoursLeft: number;
  readonly ratePerHour: number | null;
  readonly rateBasis: RateBasis | null;
  /** used / hours elapsed, after the window's first hour. */
  readonly windowAverageRate: number | null;
  readonly projectedAtReset: number | null;
  /** --target is a float, a capped or banked target an int: Python printed them differently. */
  readonly target: number | Float | null;
  readonly rateNeededForTarget: number | null;
  readonly status: Status;
  readonly note: string | null;
  readonly evenPacePerDay: number | null;
  readonly previousWindowEndedAt: number | null;
  readonly banked: BankAdvice | null;
  laneBinding: boolean;
  readonly observedAt: string;
  /** Points of this window a dollar of local spending has been worth; null while unlearned. */
  readonly tokenCost: TokenCost | null;
  /** On the binding window: what the usage credits support; null elsewhere and without credits. */
  credits: CreditPlan | null;
  /**
   * A window that says slow down: the lanes to keep running to its reset, fewer than run now
   * but never fewer than 1 (pacing slows work, it never stops it). Null on other windows.
   */
  readonly laneKeep: number | null;
  /**
   * A hub pool's window that runs dry before it resets, counting what its accounts hand back on
   * the way: the hours until it does. Null otherwise. Not in --json.
   */
  readonly dryHours: number | null;
  /**
   * A hub pool's window that accounts without its limit keep serving past (and no reset is
   * banked on): it paces nothing, so it has no target, no verdict and no say in the lanes.
   * Not in --json.
   */
  readonly othersServe: boolean;
}

/** The points a hub pool's window gets back by `until` from accounts that reset first; 0 for any other window. */
function returnedBy(w: UsageWindow, until: number): number {
  return (w.returns ?? []).reduce((sum, [at, points]) => (at <= until ? sum + points : sum), 0);
}

/**
 * The hours until a window at `used` that burns `rate` %/h is full, with the points handed
 * back on the way ([hours from now, points], in order). Null without a burn.
 */
export function hoursToEmpty(
  used: number,
  rate: number | null,
  returns: readonly (readonly [hours: number, points: number])[] | null,
): number | null {
  if (!rate || rate <= 0) {
    return null;
  }
  let left = 100 - used;
  let at = 0;
  for (const [h, points] of returns ?? []) {
    if (left - rate * (h - at) <= 0) {
      break;
    }
    left += points - rate * (h - at);
    at = h;
  }
  return at + left / rate;
}

/**
 * Where lanes are checked against a window's room over the next horizonH hours: just before
 * each point a hub pool's account hands back (room to 100%, without it yet), and at the end
 * (room to the aim, with what came back by then). [hours from now, points of room]. Any other
 * window has the one check at the end.
 */
function roomChecks(w: UsageWindow, aim: number, horizonH: number, now: number): [number, number][] {
  const checks: [number, number][] = [];
  let back = 0;
  for (const [at, points] of w.returns ?? []) {
    const h = (at - now) / 3600;
    if (h > horizonH) {
      break;
    }
    if (h > 0.05) {
      checks.push([h, 100 - w.used + back]);
    }
    back += points;
  }
  checks.push([horizonH, aim - w.used + back]);
  return checks;
}

const sameWindow = (rows: readonly HistoryRow[], w: UsageWindow) =>
  rows.filter((r) => Math.abs(r[2] - w.resetsAt) < RESET_JITTER_S);

/** The first element with the largest key, as Python's max(items, key=...). */
function maxBy<T>(items: readonly T[], key: (item: T) => number): T | undefined {
  let best: T | undefined;
  for (const item of items) {
    if (best === undefined || key(item) > key(best)) {
      best = item;
    }
  }
  return best;
}

/** The window's average burn so far (%/h), after its first hour. */
function windowAverage(w: UsageWindow, now: number): number | null {
  const start = w.resetsAt - w.lengthS;
  return now - start > 3600 ? w.used / ((now - start) / 3600) : null;
}

function rateOf(
  w: UsageWindow,
  recent: RecentRate,
  average: number | null,
  burn: LaneBurn | null,
): [number | null, RateBasis | null] {
  if (w.lengthS >= 86400) {
    // a week is bursty: pace it by what the lanes running now spend (their tokens, each over half
    // an hour), or failing that its average so far, not by the window's last minutes
    if (burn !== null && burn.basis === "tokens" && burn.each > 0) {
      return [burn.total, "lanes"];
    }
    return average === null ? [null, null] : [average, "window-average"];
  }
  const [rate, , , basis] = recent; // held to the same evidence as the lane estimate
  // no window-average fallback for short windows: right after a reset it is only the start-up burst
  return [rate, basis];
}

/** The final reading of the previous window, if this window began after it. */
function lastRollover(rows: readonly HistoryRow[], w: UsageWindow): HistoryRow | null {
  return rows.filter((r) => r[2] < w.resetsAt - RESET_JITTER_S).at(-1) ?? null;
}

/** Long-window points per short-window point, from paired readings within the same short window. */
function costRatio(shortRows: readonly HistoryRow[], longRows: readonly HistoryRow[]): number | null {
  if (shortRows.length < 2 || longRows.length < 2) {
    return null;
  }
  const nearest = (t: number) => {
    let best = longRows[0] as HistoryRow;
    for (const r of longRows) {
      if (Math.abs(r[0] - t) < Math.abs(best[0] - t)) {
        best = r;
      }
    }
    return best;
  };
  let ds = 0;
  let dl = 0;
  for (let i = 0; i + 1 < shortRows.length; i++) {
    const a = shortRows[i] as HistoryRow;
    const b = shortRows[i + 1] as HistoryRow;
    if (Math.abs(a[2] - b[2]) >= RESET_JITTER_S || b[1] < a[1]) {
      continue;
    }
    const la = nearest(a[0]);
    const lb = nearest(b[0]);
    if (Math.abs(la[0] - a[0]) < 600 && Math.abs(lb[0] - b[0]) < 600 && lb[1] >= la[1]) {
      ds += b[1] - a[1];
      dl += lb[1] - la[1];
    }
  }
  return ds >= 5 ? dl / ds : null;
}

/** The fastest burn seen in this window (%/h): the rate now, its average so far, and over spans of an hour or more. */
function peakRate(
  rows: readonly HistoryRow[],
  w: UsageWindow,
  average: number | null,
  rate: number | null,
): number | null {
  const seen = rate === null ? [] : [rate];
  if (average !== null) {
    seen.push(average);
  }
  const same = sameWindow(rows, w);
  same.forEach((a, i) => {
    const b = same.slice(i + 1).find((r) => r[0] - a[0] >= 3600);
    if (b !== undefined) {
      seen.push((b[1] - a[1]) / ((b[0] - a[0]) / 3600));
    }
  });
  return seen.length > 0 ? Math.max(...seen) : null;
}

/** Of the window's length: a stretch this long bounds the burn even if use barely moved. */
const EVIDENCE_SPAN = 0.2;
/** The share of the stretch the lane counts must cover to share the burn out. */
const LANE_COVERAGE = 0.5;
/** An unmeasured window that ends at or below its aim even at this multiple of its average burn does not bind. */
const FAR_BELOW = 2;

/**
 * How a rate was measured: over a recent stretch, as an upper bound on it, as the burn of the
 * lanes running now, or as the window's average.
 */
export type RateBasis = "recent" | "upper-bound" | "lanes" | "window-average";

export type RecentRate = readonly [
  rate: number | null,
  since: number | null,
  until: number | null,
  basis: "recent" | "upper-bound" | null,
];

/**
 * The recent burn (%/h) of a window, the stretch (since, until) it was measured on, and its
 * basis ("recent", or "upper-bound"); not the window average.
 *
 * A short stretch says little when usage comes in whole points (0% -> 2% in ten minutes is
 * anything from 6 to 18%/h). The steps up time it first (stepRate). Otherwise the stretch ends
 * at the latest reading and reaches back until use moved EVIDENCE_POINTS points: the rate is
 * then the move over the span. If it reaches back EVIDENCE_SPAN of the window first, the move
 * plus one point over the span bounds the burn from above. Anything shorter is no estimate, as
 * is a latest reading over LANE_IDLE_S old (a stale Codex snapshot). Nothing before a drop in
 * use counts (a reset cleared it without moving the window).
 */
export function recentRate(rows: readonly HistoryRow[], w: UsageWindow, now: number): RecentRate {
  let same = sameWindow(rows, w);
  const latest = same.at(-1);
  if (latest === undefined || now - latest[0] > LANE_IDLE_S) {
    return [null, null, null, null];
  }
  let drop = 0;
  for (let i = same.length - 1; i > 0; i--) {
    if ((same[i] as HistoryRow)[1] < (same[i - 1] as HistoryRow)[1]) {
      drop = i;
      break;
    }
  }
  same = same.slice(drop);
  const stepped = stepRate(same);
  if (stepped) {
    return [...stepped, "recent"];
  }
  const end = same.at(-1) as HistoryRow;
  for (const start of same.slice(0, -1).reverse()) {
    const span = end[0] - start[0];
    const moved = end[1] - start[1];
    if (span < 540) {
      continue;
    }
    if (moved >= EVIDENCE_POINTS) {
      return [moved / (span / 3600), start[0], end[0], "recent"];
    }
    if (span >= w.lengthS * EVIDENCE_SPAN) {
      return [(moved + USE_STEP) / (span / 3600), start[0], end[0], "upper-bound"];
    }
  }
  return [null, null, null, null];
}

/**
 * The burn between two moments use stepped up, [rate, since, until], or null if no pair is
 * precise enough.
 *
 * A step up between two readings crossed a whole point somewhere in the gap between them, so
 * two steps timed at their gaps' midpoints give the points between them to within half of each
 * gap in time, however few points that is: readings a minute apart time a single point in ten
 * minutes to within a tenth. The pair is the latest step and the nearest earlier one whose
 * timing keeps the rate within EVIDENCE_ERROR. The latest step must not be overdue: with no
 * step since for longer than a point takes at that rate, the burn has slowed.
 */
function stepRate(same: readonly HistoryRow[]): [number, number, number] | null {
  const steps: [level: number, at: number, gap: number][] = [];
  for (let i = 0; i + 1 < same.length; i++) {
    const a = same[i] as HistoryRow;
    const b = same[i + 1] as HistoryRow;
    if (b[1] > a[1]) {
      steps.push([b[1], (a[0] + b[0]) / 2, b[0] - a[0]]);
    }
  }
  const last = steps.at(-1);
  if (last === undefined) {
    return null;
  }
  const [level, at, gap] = last;
  for (const [level0, at0, gap0] of steps.slice(0, -1).reverse()) {
    const span = at - at0;
    if (span >= 540 && (gap0 + gap) / 2 <= EVIDENCE_ERROR * span) {
      const rate = (level - level0) / (span / 3600);
      const overdue = (((same.at(-1) as HistoryRow)[0] - (at + gap / 2)) * rate) / 3600 >= USE_STEP;
      return overdue ? null : [rate, at0, at];
    }
  }
  return null;
}

/**
 * The lanes active over (since, until], each count weighted by the time it covers; null if too
 * little is covered.
 *
 * A count covers the LANE_IDLE_S before it (a lane counts if it worked then), back to the
 * count before it, so a count taken before the lanes started says nothing about the stretch
 * after it. Time no count covers is left out; with under LANE_COVERAGE of the stretch covered
 * the lanes are not known.
 */
function laneMean(lanes: LaneReading, since: number, until: number): number | null {
  let covered = 0;
  let weighted = 0;
  let previous = since;
  const counts = [...lanes.rows, [lanes.at, lanes.active] as const].sort(
    (a, b) => a[0] - b[0] || a[1] - b[1],
  );
  for (const [t, count] of counts) {
    const lo = Math.max(previous, t - LANE_IDLE_S);
    const hi = Math.min(t, until);
    if (hi > lo) {
      covered += hi - lo;
      weighted += count * (hi - lo);
    }
    previous = Math.max(previous, t);
  }
  if (covered <= 0 || covered < LANE_COVERAGE * (until - since)) {
    return null;
  }
  return weighted / covered;
}

/** What the running lanes burn (%/h of a window): all of them, and what a new one is taken to add. */
interface LaneBurn {
  readonly total: number;
  readonly each: number;
  readonly basis: "tokens" | "shared";
  /** With the tokens basis, each spending lane's burn, highest first. */
  readonly rates: readonly number[] | null;
}

/**
 * The burn of the lanes running now: each lane's own tokens, or the window's recent burn shared
 * out over the lanes active meanwhile (time-weighted) and multiplied back up by those running
 * now. Null while there is nothing to estimate from.
 */
function laneBurn(
  recent: RecentRate,
  lanes: LaneReading | null,
  measured: readonly number[] | null,
): LaneBurn | null {
  if (measured && measured.length > 0) {
    // each lane at its own burn; a new lane is taken to burn as the running ones do on average
    const total = measured.reduce((sum, r) => sum + r, 0);
    return { total, each: total / measured.length, basis: "tokens", rates: measured };
  }
  const [rate, since, until] = recent;
  if (!lanes?.active || rate === null || rate <= 0 || since === null || until === null) {
    return null;
  }
  const mean = laneMean(lanes, since, until);
  if (!mean) {
    return null; // the lanes over that stretch are not known: the burn cannot be shared out
  }
  const each = rate / mean;
  return { total: each * lanes.active, each, basis: "shared", rates: null };
}

/**
 * How many more lanes the headroom to aim supports, each started for newH hours and then read
 * again, while the running lanes go on for runningH hours.
 *
 * supported lanes = (headroom points - running burn * runningH) / (per-lane burn * newH).
 * Null while there is nothing to estimate from.
 */
function lanePlan(
  w: UsageWindow,
  aim: number,
  runningH: number,
  newH: number,
  burn: LaneBurn | null,
  active: number,
  checks: readonly (readonly [number, number])[],
): LanePlan {
  const out: LanePlan = {
    activeLanes: active,
    perLaneRate: null,
    laneHeadroom: null,
    laneBasis: null,
    laneRates: null,
    laneHours: null,
  };
  if (aim - w.used <= 0) {
    out.laneHeadroom = 0; // already at the aim: nothing to add, estimate or not
    return out;
  }
  if (burn === null) {
    return out;
  }
  const counted = newH > 0.05 && burn.each > 0;
  if (burn.rates !== null || counted) {
    out.laneBasis = burn.basis; // each lane's own burn is reported even where no headroom is counted
  }
  if (burn.rates !== null) {
    out.laneRates = burn.rates.map((r) => roundTo(r, 2));
  }
  if (!counted) {
    return out;
  }
  out.perLaneRate = roundTo(burn.each, 2);
  out.laneHours = roundTo(newH, 2);
  // a pool's accounts that reset meanwhile hand back what they used, but only when they reset:
  // the lanes must fit the room at each check, running ones until runningH, new ones until newH
  out.laneHeadroom = Math.max(
    0,
    Math.min(
      ...checks.map(([h, room]) =>
        Math.floor((room - burn.total * Math.min(h, runningH)) / (burn.each * Math.min(h, newH))),
      ),
    ),
  );
  return out;
}

/** Whether the window ends at or below aim even at FAR_BELOW times its average burn so far (after its first hour). */
function farBelow(w: UsageWindow, aim: number, horizonH: number, now: number): boolean {
  const elapsedH = (now - (w.resetsAt - w.lengthS)) / 3600;
  return elapsedH > 1 && w.used + ((FAR_BELOW * w.used) / elapsedH) * horizonH <= aim;
}

interface WindowBank {
  readonly count: number;
  readonly credits: readonly Credit[];
  readonly unlisted: number;
}

/**
 * The banked resets to spend on window w: those whose longest cleared window is w. Null if
 * there are none. A reset that is already expired does not count. A reset with no list entry
 * (only the count is known) is taken to clear the longest window.
 */
function bankedFor(
  banked: Banked | null,
  windows: readonly UsageWindow[],
  w: UsageWindow,
  now: number,
): WindowBank | null {
  if (!banked || banked.count <= 0) {
    return null;
  }
  const longest = maxBy(windows, (x) => x.lengthS);
  const listed = banked.credits;
  const mine: Credit[] = [];
  for (const c of listed ?? []) {
    if (c.expiresAt !== null && c.expiresAt <= now) {
      continue;
    }
    const hit = windows.filter((x) => c.clears === null || c.clears.includes(x.name));
    if (hit.length > 0 && maxBy(hit, (x) => x.lengthS) === w) {
      mine.push(c);
    }
  }
  const unlisted =
    w === longest ? (listed === null ? banked.count : Math.max(0, banked.count - listed.length)) : 0;
  return mine.length > 0 || unlisted ? { count: mine.length + unlisted, credits: mine, unlisted } : null;
}

/**
 * How to use the banked resets on window w: fill it to 100% and redeem. Null with no resets
 * banked. A reset that expires before the window does sets the deadline (its expiry less
 * --redeem-margin); otherwise the window's own reset does. Running out early is fine, so there
 * is no slow down here, and the deadline is the latest time to fill, not a speed limit.
 */
function bankPlan(
  w: UsageWindow,
  rate: number | null,
  peak: number | null,
  banked: WindowBank | null,
  options: PaceOptions,
  now: number,
): BankAdvice | null {
  if (!banked) {
    return null;
  }
  const used = w.used;
  const leftH = Math.max(0, (w.resetsAt - now) / 3600);
  const known = banked.credits
    .map((c) => c.expiresAt)
    .filter((e): e is number => e !== null)
    .sort((a, b) => a - b);
  const unlisted = banked.unlisted; // expiry not reported
  // a reset is at risk when it expires before the window it clears resets: a hub pool's, before
  // its own account's window does
  let first: Credit | null = null;
  for (const c of banked.credits) {
    const at = c.expiresAt;
    if (
      at !== null &&
      at < (c.ownerResetsAt ?? w.resetsAt) &&
      (first === null || at < (first.expiresAt ?? at))
    ) {
      first = c;
    }
  }
  const risky = first?.expiresAt ?? null;
  // a hub pool's reset: only its own account has to be full by then (fill points of the pool)
  const fill = first?.fill;
  let deadline: number | null;
  let horizon: number;
  if (risky !== null) {
    deadline = Math.max(now, risky - options.redeemMargin * 3600);
    horizon = (deadline - now) / 3600;
  } else {
    deadline = null;
    horizon = leftH;
  }
  // a pool's accounts that reset by then hand back what they used
  const back = returnedBy(w, deadline ?? w.resetsAt);
  const left = fill ?? 100 - used + back;
  const needed = horizon > 0.05 ? left / horizon : null;
  let action: BankAction = "fill";
  if (fill !== undefined) {
    // a hub pool's reset expiring first goes by its own account, not the pool: redeem it once the
    // account is full, or anyway when the account cannot be filled in time
    if (fill <= 0) {
      action = "redeem";
    } else if (horizon <= 0.05 || (peak !== null && peak * horizon < fill)) {
      action = "redeem-anyway";
    }
  } else if (used >= Math.max(options.target, 100 - options.band)) {
    // at the limit, however low --target is set; with nothing about to expire, a window that
    // resets on its own soon would waste the reset (a reset whose expiry is not reported might
    // expire first: that one is redeemed)
    action = risky === null && !unlisted && leftH <= options.redeemMargin ? "wait" : "redeem";
    // a hub pool at its limit redeems a reset whose own account is full; until one is, the hub
    // still has room on the others, and a full account that refills on its own within
    // --redeem-margin, before its reset expires, would waste it
    const pooled = banked.credits.filter((c) => c.fill !== undefined);
    const full = pooled.filter((c) => (c.fill ?? 0) <= 0);
    const refillsSoon = (c: Credit) =>
      c.ownerResetsAt !== undefined &&
      c.ownerResetsAt - now <= options.redeemMargin * 3600 &&
      (c.expiresAt === null || c.expiresAt > c.ownerResetsAt);
    if (action === "redeem" && pooled.length > 0) {
      action = full.length === 0 ? "fill" : full.every(refillsSoon) ? "wait" : "redeem";
    }
  } else if (risky !== null) {
    // the peak rate is at least the current one, so out of reach at the peak is out of reach now too
    if (horizon <= 0.05 || (peak !== null && used - back + peak * horizon < 100)) {
      action = "redeem-anyway";
    }
  }
  // the reset the advice is about: the one at risk, else the next to expire
  const next = risky ?? known[0] ?? null;
  return {
    mode: risky !== null ? "expiry" : "reset",
    action,
    count: banked.count,
    expiresAt: isoOrNull(next),
    expiresInH: next === null ? null : roundTo((next - now) / 3600, 2),
    deadline: isoOrNull(deadline),
    hoursToDeadline: roundTo(horizon, 2),
    rateNeeded: needed === null ? null : roundTo(needed, 1),
    rateNow: rate === null ? null : roundTo(rate, 1),
    peakRate: peak === null ? null : roundTo(peak, 1),
    creditsWithoutExpiry: banked.credits.filter((c) => c.expiresAt === null).length,
    expiryUnlisted: unlisted,
    redeemMarginH: options.redeemMargin,
    projectedAtDeadline: rate === null ? null : roundToInt(used - back + rate * horizon),
    ...(fill === undefined ? {} : { accountShort: rate === null ? null : rate * horizon < fill }),
  };
}

/** Whether a banked reset expires too soon to fill its window first: redeem it now. */
export function tooLateToFill(bank: BankAdvice): boolean {
  return bank.action === "redeem-anyway" && bank.hoursToDeadline <= 0.05;
}

/** Whether the advice for this banked window is to redeem now. */
export function redeeming(bank: BankAdvice | null): boolean {
  return !!bank && (bank.action === "redeem" || tooLateToFill(bank));
}

/**
 * The window whose lane headroom the source reports (out is ordered short to long).
 *
 * No room at all in one window settles it (the longer on a tie); otherwise a window that
 * cannot be measured yet makes the whole source unmeasured, since it may be the one that
 * binds, unless it is roomy (far below its aim by its average burn); otherwise the least room.
 * With every window unmeasured the source is unmeasured.
 */
function bindingLane(out: readonly WindowAssessment[], roomy: ReadonlySet<string>): WindowAssessment {
  // a hub pool's window that others serve past stops no work when it runs out
  const pacing = out.filter((a) => !a.othersServe);
  const paced = pacing.length > 0 ? pacing : out;
  const notRedeeming = paced.filter((a) => !redeeming(a.banked));
  const live = notRedeeming.length > 0 ? notRedeeming : paced;
  const known = live.filter((a) => a.laneHeadroom !== null);
  const full = known.filter((a) => a.laneHeadroom === 0);
  const lastFull = full.at(-1);
  if (lastFull) {
    return lastFull;
  }
  const unmeasured = live.filter((a) => a.laneHeadroom === null);
  const blocking = unmeasured.filter((a) => !roomy.has(a.window));
  if (blocking.length > 0 || known.length === 0) {
    return (blocking[0] ?? unmeasured[0]) as WindowAssessment;
  }
  let best = known[0] as WindowAssessment;
  for (const a of known) {
    const headroom = a.laneHeadroom ?? 0;
    const bestHeadroom = best.laneHeadroom ?? 0;
    if (headroom < bestHeadroom || (headroom === bestHeadroom && live.indexOf(a) > live.indexOf(best))) {
      best = a;
    }
  }
  return best;
}

/**
 * What the usage credits support. Credits pay for work once a window is at its limit, until it
 * resets, so they count only when a window is at 100% with no lane headroom; then the lanes
 * are paced against what is left, as a window's headroom is against its aim:
 *
 *     supported lanes = (left - running draw * hours to the reset) / (per-lane draw * lane hours)
 *
 * The draw is measured from the credits' own history (`<source>-credits.csv`) with the evidence
 * a window's recent burn needs, and shared out over the lanes active meanwhile; it is in the
 * credits' own unit, so no exchange rate or price list comes into it. Without a measured draw,
 * or with nothing capping the credits, there is no count ("measuring"). Null without credits
 * to draw on, so a window at its limit with none left reads as before.
 */
function creditPlan(
  out: readonly WindowAssessment[],
  credits: UsageCredits | null,
  rows: readonly HistoryRow[],
  lanes: LaneReading | null,
  options: PaceOptions,
  now: number,
): CreditPlan | null {
  if (credits === null || (credits.left !== null && credits.left <= 0)) {
    return null;
  }
  const full = out.filter((a) => a.used >= 100 && a.laneHeadroom === 0);
  const plan: CreditPlan = {
    unit: credits.unit,
    places: credits.places,
    left: credits.left,
    drawing: full.length > 0,
    hoursLeft: null,
    ratePerHour: null,
    perLaneRate: null,
    laneHeadroom: null,
    laneHours: null,
  };
  if (!plan.drawing) {
    return plan;
  }
  const leftH = Math.max(...full.map((a) => a.hoursLeft));
  // the credits as a window with no reset: a spend counter, never bounded from above by its length
  const counter = { name: CREDITS_LOG, used: credits.spent, resetsAt: 0, lengthS: Infinity, observedAt: now };
  const recent = recentRate(rows, counter, now);
  const burn = laneBurn(recent, lanes, null);
  const newH = Math.min(options.laneHours, leftH);
  const measured = { ...plan, hoursLeft: roundTo(leftH, 2), ratePerHour: recent[0] && roundTo(recent[0], 2) };
  if (credits.left === null || burn === null || !(burn.each > 0) || newH <= 0.05) {
    return measured; // nothing caps the credits, or their draw is not measured yet
  }
  return {
    ...measured,
    perLaneRate: roundTo(burn.each, 2),
    laneHeadroom: Math.max(0, Math.floor((credits.left - burn.total * leftH) / (burn.each * newH))),
    laneHours: roundTo(newH, 2),
  };
}

export function assess(
  source: HistoryKey,
  windows: readonly UsageWindow[],
  options: PaceOptions,
  banked: Banked | null,
  lanes: LaneReading | null,
  now: number,
  tokens: TokenUse | null = null,
  credits: UsageCredits | null = null,
): WindowAssessment[] {
  const out: WindowAssessment[] = [];
  const roomy = new Set<string>();
  const rows = new Map(windows.map((w) => [w.name, read(logPath(options.state, source, w.name))]));
  const rowsOf = (w: UsageWindow) => rows.get(w.name) ?? [];
  const short = windows[0] as UsageWindow;
  const long = windows.length > 1 ? (windows.at(-1) as UsageWindow) : null;
  let plan = options.plan;
  const banks = new Map(windows.map((w) => [w.name, bankedFor(banked, windows, w, now)]));
  // a hub pool's window that accounts without its limit keep serving past paces nothing: when it
  // runs out the hub routes to them (a reset banked on it keeps its advice)
  const servedPast = (w: UsageWindow) => w.othersServe === true && !banks.get(w.name);
  if (
    plan === "fill" &&
    long !== null &&
    options.reserve > 0 &&
    long.used >= 100 - options.reserve &&
    !banks.get(long.name)
  ) {
    plan = "even"; // the long window is down to its reserve: stop filling short windows, make the rest last
  }
  for (const w of windows) {
    const r = rowsOf(w);
    const recent = recentRate(r, w, now);
    const tokenCost = tokens ? fitTokenCost(r, tokens) : null;
    const measured = tokens && tokenCost ? laneRates(tokens, tokenCost, now) : null;
    const burn = laneBurn(recent, lanes, measured);
    const average = windowAverage(w, now);
    const [rate, basis] = rateOf(w, recent, average, burn);
    const estimate = basis === "upper-bound" ? null : rate; // a bound can show room left, never on target or over
    const leftH = Math.max(0, (w.resetsAt - now) / 3600);
    let target: number | Float | null = new Float(options.target);
    let note: string | null = null;
    // (a long window others serve past caps nothing: it paces nothing itself)
    if (plan === "even" && long !== null && w === short && !servedPast(long)) {
      const k = costRatio(r, rowsOf(long));
      if (k) {
        const windowsLeft = Math.max(1, (long.resetsAt - now) / short.lengthS);
        const afford = (100 - long.used) / windowsLeft / k; // short-window points this window may use
        const cap = short.used + afford * Math.min(1, leftH / (short.lengthS / 3600));
        if (cap < options.target) {
          target = roundToInt(cap);
          note = `capped by ${long.name} (1 ${short.name} point = ${formatFixed(k, 2)} ${long.name} points)`;
        }
      }
    }
    if (plan === "even" && long !== null && w === long && !servedPast(short)) {
      target = null; // the long window is paced through the short window's cap
    }
    const served = servedPast(w);
    if (served) {
      target = null;
      note = `accounts without a ${w.name} limit keep the hub serving`;
    }
    // a pool's accounts that reset before it hand back what they used
    const back = returnedBy(w, w.resetsAt);
    const returns = w.returns ? w.returns.map(([at, points]) => [(at - now) / 3600, points] as const) : null;
    const projected = estimate === null ? null : w.used - back + estimate * leftH;
    // a pool can run dry before an account hands its window back, even if it ends below 100%
    const dryH = returns ? hoursToEmpty(w.used, estimate, returns) : null;
    let goal = target === null ? null : targetValue(target);
    let needed = goal !== null && leftH > 0.05 ? (goal - w.used + back) / leftH : null;
    const bank = bankPlan(
      w,
      estimate,
      peakRate(r, w, average, estimate),
      banks.get(w.name) ?? null,
      options,
      now,
    );
    let ahead: number | null = null;
    if (bank) {
      // the longest window is filled to 100% and then redeemed
      target = 100;
      note = null;
      goal = 100;
      // a hub pool's expiring reset only asks its account to be full by then: the pool itself
      // lands on 100% at its reset
      needed =
        bank.accountShort === undefined
          ? bank.rateNeeded
          : leftH > 0.05
            ? (100 - w.used + back) / leftH
            : null;
      ahead = bank.projectedAtDeadline;
    }
    let status: Status;
    let even = 0;
    if (goal === null) {
      even = (100 - w.used) / Math.max(leftH / 24, 0.01);
      status = "info";
    } else if (bank) {
      if (bank.action === "redeem") {
        status = "on-target";
      } else if (bank.action === "redeem-anyway") {
        status = "under";
      } else if (bank.accountShort !== undefined) {
        status = bank.accountShort === null ? "measuring" : bank.accountShort ? "under" : "on-target";
      } else if (ahead === null) {
        status = "measuring";
      } else {
        status = ahead < 100 - options.band ? "under" : "on-target";
      }
    } else if (projected === null) {
      const bounded = basis === "upper-bound" && rate !== null;
      status = bounded && w.used + rate * leftH < goal - options.band ? "under" : "measuring";
    } else if (projected > Math.min(100, goal + 3) || (dryH !== null && dryH < leftH)) {
      status = "over";
    } else if (projected < goal - options.band) {
      status = "under";
    } else {
      status = "on-target";
    }
    const previous = lastRollover(r, w);
    // the aim is the target (100% with a reset banked); a window paced through another's cap makes the rest last to 100%
    const aim = goal === null ? 100 : goal;
    // a new lane is started for --lane-hours and then read again. The running lanes are taken to
    // go on until the window resets; with a reset banked running out early is fine (it is
    // redeemed then), so they too count only until the next reading
    const newH = Math.min(options.laneHours, leftH);
    const runningH = bank ? newH : leftH;
    const active = lanes ? lanes.active : 0;
    const lane = lanePlan(w, aim, runningH, newH, burn, active, roomChecks(w, aim, runningH, now));
    // slow down never means stop: the lanes that fit every check to the reset, fewer than run now
    // and never fewer than 1
    let laneKeep: number | null = null;
    if (status === "over") {
      laneKeep = 1;
      if (active > 1 && estimate !== null && estimate > 0 && leftH > 0.05) {
        // this machine's lanes at their own burn where it is known; the rest of the burn (other
        // machines on a hub's pool) is taken to go on whatever these lanes do
        const local = burn !== null && burn.each > 0 ? burn : null;
        const each = local ? local.each : estimate / active;
        const elsewhere = local ? Math.max(0, estimate - local.total) : 0;
        const fit = Math.min(
          ...roomChecks(w, aim, leftH, now).map(([h, room]) =>
            Math.floor((room - elsewhere * h) / (each * h)),
          ),
        );
        laneKeep = Math.max(1, Math.min(active - 1, fit)); // fewer than run, whatever --target is
      }
    }
    if (redeeming(bank)) {
      // redeem first: the lanes the window takes afterwards are another question
      lane.perLaneRate = null;
      lane.laneHeadroom = null;
      lane.laneBasis = null;
      lane.laneRates = null;
      lane.laneHours = null;
    } else if (bank && bank.action === "wait") {
      lane.laneHeadroom = 0; // full until it resets on its own
      lane.laneHours = null;
    } else if (
      lane.laneHeadroom === null &&
      !bank &&
      !served &&
      projected !== null &&
      (projected > 100 || (dryH !== null && dryH < leftH))
    ) {
      lane.laneHeadroom = 0; // no per-lane estimate yet, but already on pace to run out
    }
    out.push({
      window: w.name,
      used: w.used,
      resetsAt: isoUtc(w.resetsAt),
      hoursLeft: roundTo(leftH, 2),
      ratePerHour: rate === null ? null : roundTo(rate, 1),
      rateBasis: basis,
      windowAverageRate: average === null ? null : roundTo(average, 1),
      projectedAtReset: projected === null ? null : roundToInt(projected),
      target,
      rateNeededForTarget: needed === null ? null : roundTo(needed, 1),
      status,
      note,
      evenPacePerDay: target === null && !served ? roundTo(even, 1) : null,
      previousWindowEndedAt: previous === null ? null : previous[1],
      banked: bank,
      ...lane,
      laneBinding: false,
      observedAt: isoUtc(w.observedAt),
      tokenCost,
      credits: null,
      laneKeep,
      dryHours: dryH !== null && dryH < leftH ? dryH : null,
      othersServe: served,
    });
    if (farBelow(w, aim, runningH, now)) {
      roomy.add(w.name);
    }
  }
  const binding = bindingLane(out, roomy);
  binding.laneBinding = true;
  binding.credits = creditPlan(
    out,
    credits,
    read(logPath(options.state, source, CREDITS_LOG)),
    lanes,
    options,
    now,
  );
  return out;
}

/** The usage credits of one source's assessment; null without credits. */
export function creditsOf(res: readonly WindowAssessment[]): CreditPlan | null {
  return res.find((x) => x.laneBinding)?.credits ?? null;
}

/**
 * The lanes one source supports and the pool they draw on: the plan's windows, or the usage
 * credits once a window is at its limit; [more lanes, per-lane rate, window, hours, pool].
 */
export function laneSupply(
  res: readonly WindowAssessment[],
): [number | null, number | null, string, number | null, "plan" | "usage-credits"] {
  const [more, per, window, hours] = laneSummary(res);
  const credits = creditsOf(res);
  if (credits?.drawing) {
    return [credits.laneHeadroom, credits.perLaneRate, window, credits.laneHours, "usage-credits"];
  }
  return [more, per, window, hours, "plan"];
}

/**
 * The lanes one source supports: [more lanes, per-lane rate, window that binds, hours each new
 * lane is given]; more is null while unmeasured.
 */
export function laneSummary(
  res: readonly WindowAssessment[],
): [number | null, number | null, string, number | null] {
  const a = res.find((x) => x.laneBinding) as WindowAssessment;
  return [a.laneHeadroom, a.perLaneRate, a.window, a.laneHours];
}
