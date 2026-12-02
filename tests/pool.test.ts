// A hub pool's window as assess sees it, which the Python version did not have: accounts that
// reset before the pool hand back what they used, at their own reset; a reset banked on one
// account only needs that account filled before it expires; and slow down keeps lanes. Each
// case drives assess directly, with a day-long window paced by its average so far.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assess, type PaceOptions } from "../src/assess.ts";
import { poolBanked, poolBlocked, poolMembers, poolWindows } from "../src/hub.ts";
import { recommend } from "../src/plan.ts";
import { Float } from "../src/python-format.ts";
import { accountLines, bankedLines, lanePhrase, Wording } from "../src/report.ts";
import type { Banked, HubAccount, LaneReading, UsageWindow } from "../src/usage.ts";

const NOW = 1_800_000_000;
const H = 3600;

let state: string;
let options: PaceOptions;

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "agent-pace-pool-"));
  options = { target: 100, band: 3, plan: "fill", reserve: 10, redeemMargin: 2, laneHours: 1, state };
});

afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});

/** A day-long pool window at `used`, resetting in leftH, with [hours from now, points] handed back. */
function day(used: number, leftH: number, returns: [number, number][] = []): UsageWindow {
  return {
    name: "1d",
    used,
    resetsAt: NOW + leftH * H,
    lengthS: 24 * H,
    observedAt: NOW,
    ...(returns.length > 0 ? { returns: returns.map(([h, p]) => [NOW + h * H, p] as const) } : {}),
  };
}

function hubAccount(
  label: string,
  windows: UsageWindow[],
  limits: string[],
  banked: Banked | null,
): HubAccount {
  return {
    label,
    plan: null,
    weight: null,
    state: "ok",
    detail: null,
    readAt: NOW,
    coolingDown: false,
    coolingUntil: null,
    coolingReason: null,
    windows,
    limits,
    banked,
  };
}

const lanes = (active: number, rows: [number, number][] = []): LaneReading => ({ active, rows, at: NOW });

describe("PoolReturns", () => {
  test("a pool that runs dry before an account hands its window back says slow down", () => {
    // 90% at 90 / 21h = 4.29%/h: dry in 2.3h, before 30 points come back at 2.5h, though it would
    // end at 90 - 30 + 4.29 * 3 = 73%
    const [a] = assess("claude-pool", [day(90, 3, [[2.5, 30]])], options, null, null, NOW);
    expect([a?.status, a?.projectedAtReset, a?.laneHeadroom]).toEqual(["over", 73, 0]);
    expect(a?.dryHours).toBeCloseTo(10 / (90 / 21), 9);
  });

  test("slow down keeps the lanes that last to the first return, fewer than run", () => {
    // 20 lanes at 4.29 / 20 = 0.214%/h each: 10 points last floor(10 / (0.214 * 2.5)) = 18 of them
    // to the return at 2.5h; with the 40 points by the reset, 62 would fit
    const [a] = assess("claude-pool", [day(90, 3, [[2.5, 30]])], options, null, lanes(20), NOW);
    expect(a?.laneKeep).toBe(18);
  });

  test("slow down keeps this machine's lanes at their own burn, with the rest of the pool's going on", () => {
    // the pool burns 4.29%/h by its average; this machine's 10 lanes 3%/h (0.3 each) by the last
    // hour, so 1.29%/h is burned elsewhere: (10 - 1.29 * 3) / (0.3 * 3) fits 6, not the 7 that
    // sharing the whole burn among these lanes would
    writeFileSync(
      join(state, "claude-pool-1d.csv"),
      `${NOW - H},87.0,${NOW + 3 * H}\r\n${NOW},90.0,${NOW + 3 * H}\r\n`,
    );
    const counts = Array.from({ length: 13 }, (_, i) => [NOW - H + i * 300, 10] as [number, number]);
    const [a] = assess("claude-pool", [day(90, 3)], options, null, lanes(10, counts), NOW);
    expect([a?.status, a?.laneKeep]).toEqual(["over", 6]);
  });

  test("lane headroom fits the room before each return, not only at the reset", () => {
    // the pool's burn measured at 4%/h over the last hour, shared by 2 lanes: 2%/h each
    writeFileSync(
      join(state, "claude-pool-1d.csv"),
      `${NOW - H},46.0,${NOW + 10 * H}\r\n${NOW},50.0,${NOW + 10 * H}\r\n`,
    );
    const counts = Array.from({ length: 13 }, (_, i) => [NOW - H + i * 300, 2] as [number, number]);
    const [a] = assess("claude-pool", [day(50, 10, [[8, 40]])], options, null, lanes(2, counts), NOW);
    // before the 40 points at 8h: (50 - 4 * 8) / 2 = 9 new lanes; by the reset (90 - 4 * 10) / 2 = 25
    expect([a?.perLaneRate, a?.laneHeadroom]).toEqual([2, 9]);
  });
});

describe("PoolBankedResets", () => {
  /** A reset banked on one account, expiring in 6h (a deadline 4h away), with `fill` of its account left. */
  const bankedWith = (fill: number): Banked => ({
    count: 1,
    credits: [{ expiresAt: NOW + 6 * H, title: null, clears: null, fill }],
  });

  test("an expiring reset only needs its account filled, and the pool lands on 100% at its reset", () => {
    // 50% at 50 / 14h = 3.57%/h: 14.3 points by the deadline fill the account's 10, though the
    // pool would be at 64%
    const [a] = assess("claude-pool", [day(50, 10)], options, bankedWith(10), null, NOW);
    expect([a?.status, a?.banked?.action, a?.banked?.rateNeeded, a?.rateNeededForTarget]).toEqual([
      "on-target",
      "fill",
      2.5,
      5,
    ]);
  });

  test("an account short of full at the rate now asks for work", () => {
    // 14.3 points by the deadline at 3.57%/h, 14.5 to fill: short now, but within reach at the
    // 6%/h peak seen over an hour of this window
    writeFileSync(
      join(state, "claude-pool-1d.csv"),
      `${NOW - 2 * H},40.0,${NOW + 10 * H}\r\n${NOW - H},46.0,${NOW + 10 * H}\r\n`,
    );
    const [a] = assess("claude-pool", [day(50, 10)], options, bankedWith(14.5), null, NOW);
    expect([a?.status, a?.banked?.action, a?.banked?.peakRate]).toEqual(["under", "fill", 6]);
  });

  test("a reset that outlasts the pool's window is filled by its reset, counting what comes back", () => {
    // 50%, 20 points back at 4h: 70 points to fill by the reset in 10h; at 3.57%/h it ends at
    // 50 - 20 + 35.7 = 66%
    const banked: Banked = { count: 1, credits: [{ expiresAt: NOW + 48 * H, title: null, clears: null }] };
    const [a] = assess("claude-pool", [day(50, 10, [[4, 20]])], options, banked, null, NOW);
    expect([a?.banked?.mode, a?.banked?.rateNeeded, a?.banked?.projectedAtDeadline]).toEqual([
      "reset",
      7,
      66,
    ]);
  });

  test("an account already at its limit is redeemed, and plan says the account is, not the provider", () => {
    const res = assess("claude-pool", [day(50, 10)], options, bankedWith(0), null, NOW);
    expect([res[0]?.status, res[0]?.banked?.action]).toEqual(["on-target", "redeem"]);
    const [route, redeem, text] = recommend({ claude: res }, {}, 10, new Wording("UTC"), new Set(["claude"]));
    expect([route, redeem]).toEqual(["claude", true]);
    expect(text).toStartWith(
      "a Claude hub account is at its limit: redeem its banked reset on the hub (1 left, ",
    );
  });

  test("a reset only clears the windows its account's plan limits", () => {
    const banked = poolBanked({
      url: "https://hub.test",
      observedAt: NOW,
      accounts: [
        hubAccount(
          "session only",
          [{ name: "5h", used: 40, resetsAt: NOW + 2 * H, lengthS: 5 * H, observedAt: NOW }],
          ["5h"],
          {
            count: 1,
            credits: [{ expiresAt: NOW + 24 * H, title: null, clears: ["5h", "7d"] }],
          },
        ),
        hubAccount(
          "weekly",
          [{ name: "7d", used: 60, resetsAt: NOW + 72 * H, lengthS: 168 * H, observedAt: NOW }],
          ["7d"],
          {
            count: 0,
            credits: [],
          },
        ),
      ],
    });
    expect(banked?.credits?.map((c) => c.clears)).toEqual([["5h"]]);
  });

  test("no reset on the accounts read is no reset known while another's are unknown", () => {
    const pool = (second: Banked | null) =>
      poolBanked({
        url: "https://hub.test",
        observedAt: NOW,
        accounts: [
          hubAccount("a", [], ["7d"], { count: 0, credits: [] }),
          hubAccount("b", [], ["7d"], second),
        ],
      });
    expect(pool(null)).toBeNull();
    expect(pool({ count: 0, credits: [] })).toEqual({ count: 0, credits: [] });
  });

  test("an account gaining or losing a window's limit starts the pool's history over", () => {
    const members = (limits: string[]) =>
      poolMembers({
        url: "https://hub.test",
        observedAt: NOW,
        accounts: [hubAccount("a", [], limits, null)],
      });
    expect(members(["5h", "7d"])).not.toBe(members(["7d"]));
  });

  test("an account that has not started the window the reset clears has all of it to fill", () => {
    const account = (label: string, windows: UsageWindow[], expiresInH: number): HubAccount => ({
      label,
      plan: null,
      weight: null,
      state: "ok",
      detail: null,
      readAt: NOW,
      coolingDown: false,
      coolingUntil: null,
      coolingReason: null,
      windows,
      limits: ["7d"],
      banked: { count: 1, credits: [{ expiresAt: NOW + expiresInH * H, title: null, clears: ["7d"] }] },
    });
    const week = { name: "7d", used: 60, resetsAt: NOW + 72 * H, lengthS: 168 * H, observedAt: NOW };
    const banked = poolBanked({
      url: "https://hub.test",
      observedAt: NOW,
      accounts: [account("busy", [week], 48), account("idle", [], 24)],
    });
    // each is half the pool: busy has 40% of its own left, idle all of it
    expect(banked?.credits?.map((c) => c.fill)).toEqual([20, 50]);
  });

  test("a pooled reset is at risk by its own account's reset, not the pool's", () => {
    // the pool resets in 10h; the reset expires in 30h, before its account's own window resets
    // in 48h: at risk, though it outlasts the pool's reset
    const late: Banked = {
      count: 1,
      credits: [
        { expiresAt: NOW + 30 * H, title: null, clears: null, fill: 10, ownerResetsAt: NOW + 48 * H },
      ],
    };
    expect(assess("claude-pool", [day(50, 10)], options, late, null, NOW)[0]?.banked?.mode).toBe("expiry");
    // its account is full but refills on its own in an hour, a day before the reset expires: not
    // at risk, so it is kept, as on one login
    const refills: Banked = {
      count: 1,
      credits: [{ expiresAt: NOW + 24 * H, title: null, clears: null, fill: 0, ownerResetsAt: NOW + H }],
    };
    const [a] = assess("claude-pool", [day(50, 10)], options, refills, null, NOW);
    expect([a?.banked?.mode, a?.banked?.action]).toEqual(["reset", "fill"]);
  });

  test("a pooled reset on an account that has not started its window is always at risk", () => {
    const idle = poolBanked({
      url: "https://hub.test",
      observedAt: NOW,
      accounts: [
        hubAccount("idle", [], ["1d"], {
          count: 1,
          credits: [{ expiresAt: NOW + 30 * H, title: null, clears: null }],
        }),
        hubAccount("busy", [day(50, 10)], ["1d"], { count: 0, credits: [] }),
      ],
    });
    // it expires after the pool's reset in 10h, but the idle account has no reset of its own
    const [a] = assess("claude-pool", [day(25, 10)], options, idle, null, NOW);
    expect([a?.banked?.mode, a?.banked?.expiresInH]).toEqual(["expiry", 30]);
  });

  test("the expiry shown is the one at risk", () => {
    // a reset expiring in 5h on an account that refills in 1h is safe; the one at risk expires in 8h
    const two: Banked = {
      count: 2,
      credits: [
        { expiresAt: NOW + 5 * H, title: null, clears: null, fill: 0, ownerResetsAt: NOW + H },
        { expiresAt: NOW + 8 * H, title: null, clears: null, fill: 10, ownerResetsAt: NOW + 48 * H },
      ],
    };
    const [a] = assess("claude-pool", [day(50, 10)], options, two, null, NOW);
    expect([a?.banked?.mode, a?.banked?.expiresInH, a?.banked?.hoursToDeadline]).toEqual(["expiry", 8, 6]);
  });

  test("a pool at its limit keeps a reset whose full account refills on its own soon", () => {
    const soon: Banked = {
      count: 1,
      credits: [{ expiresAt: NOW + 24 * H, title: null, clears: null, fill: 0, ownerResetsAt: NOW + H }],
    };
    const res = assess("claude-pool", [day(100, 50)], options, soon, null, NOW);
    expect(res[0]?.banked?.action).toBe("wait");
    expect(bankedLines("claude", res, new Wording("UTC"), true)).toEqual([
      "at limit, but a full account refills on its own within 2.0h: keep the banked reset (1 left, next expires Sat 16 Jan 08:00)",
    ]);
  });

  test("a pool at its limit redeems a reset only once its own account is full", () => {
    // the pool at 98% with --target 97; the reset outlasts its account's reset, which has 10 points left
    options = { ...options, target: 97 };
    const room = (fill: number): Banked => ({
      count: 1,
      credits: [{ expiresAt: NOW + 48 * H, title: null, clears: null, fill, ownerResetsAt: NOW + 20 * H }],
    });
    expect(assess("claude-pool", [day(98, 10)], options, room(10), null, NOW)[0]?.banked?.action).toBe(
      "fill",
    );
    expect(assess("claude-pool", [day(98, 10)], options, room(0), null, NOW)[0]?.banked?.action).toBe(
      "redeem",
    );
  });

  test("a pool near its limit redeems a pooled reset only once its account is full", () => {
    // the pool at 98% with --target 97, but the reset's account still has 2 points to fill
    options = { ...options, target: 97 };
    const [a] = assess("claude-pool", [day(98, 10)], options, bankedWith(2), null, NOW);
    expect(a?.banked?.action).toBe("fill");
  });
});

describe("PoolSpentWeek", () => {
  /** A Claude window `leftH` from its reset: 5h or 7d. */
  const win = (name: "5h" | "7d", used: number, leftH: number): UsageWindow => ({
    name,
    used,
    resetsAt: NOW + leftH * H,
    lengthS: (name === "5h" ? 5 : 168) * H,
    observedAt: NOW,
  });
  const pool = (accounts: HubAccount[]) => ({ url: "https://hub.test", observedAt: NOW, accounts });
  const both = ["5h", "7d"];
  // claude 4: a session running; claude 8: its week spent, no session; claude 5 and 6: no 5h limit
  const four = () => hubAccount("claude 4", [win("5h", 42, 3), win("7d", 63, 135)], both, null);
  const eight = () => ({ ...hubAccount("claude 8", [win("7d", 100, 132)], both, null), coolingDown: true });
  const five = () => hubAccount("claude 5", [win("7d", 48, 137)], ["7d"], null);
  const six = () => hubAccount("claude 6", [win("7d", 0, 160)], ["7d"], null);

  test("an account whose week is spent is full in the 5h, and accounts without a 5h limit serve past it", () => {
    const [session, week] = poolWindows("claude", pool([four(), eight(), five(), six()]), NOW);
    // (42 + 100) / 2, resetting with claude 4's session; claude 8's week resets after it
    expect(session).toEqual({
      name: "5h",
      used: 71,
      resetsAt: NOW + 3 * H,
      lengthS: 5 * H,
      observedAt: NOW,
      othersServe: true,
    });
    // every account is in the week's pool: no account outside it serves past it
    expect([week?.used, week?.othersServe]).toEqual([52.75, undefined]);
  });

  test("a spent session does not count the week as full", () => {
    const spent = hubAccount("claude 4", [win("5h", 100, 3), win("7d", 63, 135)], both, null);
    const [session, week] = poolWindows("claude", pool([spent, five()]), NOW);
    expect([session?.used, week?.used]).toEqual([100, 55.5]);
  });

  test("no account without a 5h limit that can serve: the 5h is the pool's to pace", () => {
    const cooling = { ...five(), coolingDown: true };
    const spentWeek = hubAccount("claude 6", [win("7d", 100, 20)], ["7d"], null);
    const [session] = poolWindows("claude", pool([four(), eight(), cooling, spentWeek]), NOW);
    expect([session?.used, session?.othersServe]).toEqual([71, undefined]);
  });

  test("a blocked account gets its room back when its week resets, as the limits page counts it", () => {
    const other = hubAccount("other", [win("5h", 20, 3), win("7d", 30, 100)], both, null);
    // the week resets in 2h, before the session that has 60% left: 60 of its points come back then
    const running = hubAccount("running", [win("5h", 40, 4), win("7d", 100, 2)], both, null);
    expect(poolWindows("claude", pool([other, running]), NOW)[0]).toEqual({
      name: "5h",
      used: 60,
      resetsAt: NOW + 3 * H,
      lengthS: 5 * H,
      observedAt: NOW,
      returns: [[NOW + 2 * H, 30]],
    });
    // with the session resetting before the pool, its other 40% comes back at its own reset
    const soon = hubAccount("other", [win("5h", 20, 4.5), win("7d", 30, 100)], both, null);
    expect(poolWindows("claude", pool([soon, running]), NOW)[0]?.returns).toEqual([
      [NOW + 2 * H, 30],
      [NOW + 4 * H, 20],
    ]);
    // the session resets first: all of it comes back with the week
    const later = hubAccount("later", [win("5h", 40, 1), win("7d", 100, 2)], both, null);
    expect(poolWindows("claude", pool([other, later]), NOW)[0]?.returns).toEqual([[NOW + 2 * H, 50]]);
    // a spent session that resets after the week: it comes back with the session
    const full = hubAccount("full", [win("5h", 100, 2.5), win("7d", 100, 1)], both, null);
    expect(poolWindows("claude", pool([other, full]), NOW)[0]?.returns).toEqual([[NOW + 2.5 * H, 50]]);
    // a week that has reset since it was read blocks nothing
    const reset = hubAccount("reset", [win("7d", 100, -0.1)], both, null);
    expect(poolWindows("claude", pool([other, reset]), NOW)[0]?.used).toBe(10);
  });

  test("a window every account is blocked in resets when the first gets its room back", () => {
    // not a window's length from now, which would move with every reading; a session that
    // resets before its week does comes back with the week
    const a = hubAccount("a", [win("5h", 40, 2), win("7d", 100, 30)], both, null);
    const b = hubAccount("b", [win("7d", 100, 50)], both, null);
    const [session] = poolWindows("claude", pool([a, b]), NOW);
    expect([session?.used, session?.resetsAt, session?.returns]).toEqual([100, NOW + 30 * H, undefined]);
    // an idle account that could start a session keeps the window's length from now
    const idle = hubAccount("idle", [win("7d", 10, 50)], both, null);
    expect(poolWindows("claude", pool([a, idle]), NOW)[0]?.resetsAt).toBe(NOW + 5 * H);
  });

  test("the accounts a spent week blocks, and in which windows", () => {
    expect(poolBlocked(pool([four(), eight(), five(), six()]), NOW)).toEqual(["claude 8\u00005h"]);
    // a spent session blocks nothing, and a week not quite spent neither
    const spentSession = hubAccount("claude 4", [win("5h", 100, 3), win("7d", 63, 135)], both, null);
    const almost = hubAccount("claude 8", [win("7d", 99, 132)], both, null);
    expect(poolBlocked(pool([spentSession, almost]), NOW)).toEqual([]);
  });

  test("a window others serve past paces nothing and binds no lanes", () => {
    // 71% at 18%/h with 3h left would say slow down; claude 5 and 6 keep the hub serving
    writeFileSync(
      join(state, "claude-pool-5h.csv"),
      `${NOW - 1800},62.0,${NOW + 3 * H}\r\n${NOW - 900},66.5,${NOW + 3 * H}\r\n${NOW},71.0,${NOW + 3 * H}\r\n`,
    );
    const session = { ...win("5h", 71, 3), othersServe: true };
    const week = win("7d", 50, 100);
    const [a, b] = assess("claude-pool", [session, week], options, null, lanes(2), NOW);
    expect([a?.ratePerHour, a?.projectedAtReset]).toEqual([18, 125]);
    expect([a?.status, a?.target, a?.laneKeep, a?.laneBinding, a?.evenPacePerDay, a?.othersServe]).toEqual([
      "info",
      null,
      null,
      false,
      null,
      true,
    ]);
    expect(a?.note).toBe("accounts without a 5h limit keep the hub serving");
    expect([b?.laneBinding, b?.othersServe]).toEqual([true, false]);
    // on pace to run out with no per-lane burn known, it is not given a headroom of 0
    expect(assess("claude-pool", [session, week], options, null, null, NOW)[0]?.laneHeadroom).toBeNull();
    // full, it does not take the lanes from a week with room
    const roomy = assess(
      "claude-pool",
      [{ ...session, used: 100 }, win("7d", 20, 100)],
      options,
      null,
      lanes(2),
      NOW,
    );
    expect([roomy[0]?.laneBinding, roomy[1]?.laneBinding]).toEqual([false, true]);
    expect(lanePhrase(roomy)).not.toContain("no lane headroom");
    // plan does not route work away from Claude for it, even at its limit
    const codex = assess("codex", [win("7d", 10, 100)], options, null, null, NOW);
    const plan = (claude: UsageWindow) =>
      recommend(
        { claude: assess("claude-pool", [claude, week], options, null, null, NOW), codex },
        {},
        10,
        new Wording("UTC"),
        new Set(["claude"]),
      );
    expect(plan({ ...session, used: 100 })[2]).not.toContain("5h at 100%");
    expect(plan(win("5h", 100, 3))).toEqual(["codex", false, "Claude 5h at 100%: route work to Codex"]);
  });

  test("a pool whose week nears its limit is paced by the week when others serve past the 5h", () => {
    // 95% with 20h left at 95 / 148 = 0.64%/h ends past 100%: the reserve would pace the week
    // through the 5h's cap, but the 5h paces nothing, so the week keeps its own target and verdict
    const session = { ...win("5h", 50, 3), othersServe: true };
    const [a, b] = assess("claude-pool", [session, win("7d", 95, 20)], options, null, null, NOW);
    expect([a?.status, a?.target]).toEqual(["info", null]);
    expect([b?.status, b?.target === null, b?.laneBinding]).toEqual(["over", false, true]);
    // with --plan even as well
    const even = assess(
      "claude-pool",
      [session, win("7d", 95, 20)],
      { ...options, plan: "even" },
      null,
      null,
      NOW,
    );
    expect([even[1]?.status, even[1]?.target === null]).toEqual(["over", false]);
  });

  test("a week others serve past caps no 5h, under the even plan or at its reserve", () => {
    // paired readings make 1 point of 5h cost 0.1 of 7d: at 96% the week would cap the 5h at 56%
    writeFileSync(
      join(state, "claude-pool-5h.csv"),
      `${NOW - 1800},40.0,${NOW + 3 * H}\r\n${NOW - 600},50.0,${NOW + 3 * H}\r\n`,
    );
    writeFileSync(
      join(state, "claude-pool-7d.csv"),
      `${NOW - 1800},95.0,${NOW + 20 * H}\r\n${NOW - 600},96.0,${NOW + 20 * H}\r\n`,
    );
    const week = { ...win("7d", 96, 20), othersServe: true };
    const capped = assess("claude-pool", [win("5h", 50, 3), win("7d", 96, 20)], options, null, null, NOW);
    expect([capped[0]?.target, capped[0]?.note?.startsWith("capped by 7d")]).toEqual([56, true]);
    for (const plan of ["fill", "even"] as const) {
      const [a, b] = assess("claude-pool", [win("5h", 50, 3), week], { ...options, plan }, null, null, NOW);
      expect([plan, a?.target instanceof Float ? a.target.value : a?.target, a?.note, b?.status]).toEqual([
        plan,
        100,
        null,
        "info",
      ]);
    }
  });

  test("a pool whose every window others serve past never says to route work elsewhere", () => {
    const session = { ...win("5h", 100, 3), othersServe: true };
    const res = assess(
      "claude-pool",
      [session, { ...win("7d", 40, 100), othersServe: true }],
      options,
      null,
      null,
      NOW,
    );
    expect(lanePhrase(res)).toBe("no lane headroom: start nothing new, but keep 1 lane running");
  });

  test("a reset banked on a window others serve past keeps its advice", () => {
    const banked: Banked = { count: 1, credits: [{ expiresAt: NOW + 48 * H, title: null, clears: ["5h"] }] };
    const session = { ...win("5h", 50, 3), othersServe: true };
    const [a] = assess("claude-pool", [session, win("7d", 50, 100)], options, banked, null, NOW);
    expect([a?.othersServe, a?.target, a?.banked?.action]).toEqual([false, 100, "fill"]);
  });
});

describe("PoolHeldByHub", () => {
  /** A Codex window `leftH` from its reset: 5h or 7d. */
  const win = (name: "5h" | "7d", used: number, leftH: number): UsageWindow => ({
    name,
    used,
    resetsAt: NOW + leftH * H,
    lengthS: (name === "5h" ? 5 : 168) * H,
    observedAt: NOW,
  });
  const pool = (accounts: HubAccount[]) => ({ url: "https://hub.test", observedAt: NOW, accounts });
  const both = ["5h", "7d"];
  /** An account the hub is cooling down until `untilH` from now, for `reason`. */
  const cooling = (account: HubAccount, untilH: number | null, reason: string | null): HubAccount => ({
    ...account,
    coolingDown: true,
    coolingUntil: untilH === null ? null : NOW + untilH * H,
    coolingReason: reason,
  });
  // its week reset early, but the hub still holds it for the 429 that named a reset 20h away
  const held = () =>
    cooling(hubAccount("codex 1", [win("5h", 0, 4), win("7d", 0, 140)], both, null), 20, "quota");
  const other = () => hubAccount("codex 2", [win("5h", 20, 3), win("7d", 30, 100)], both, null);

  test("an account the hub holds for a quota limit its windows do not show is full until the hub lets it go", () => {
    const [session, week] = poolWindows("codex", pool([held(), other()]), NOW);
    // its session resets before the hub lets it go, so all of it comes back then, after the pool's reset
    expect(session).toEqual({ name: "5h", used: 60, resetsAt: NOW + 3 * H, lengthS: 5 * H, observedAt: NOW });
    // its week comes back whole when the hub lets it go, before the pool's week resets
    expect(week).toEqual({
      name: "7d",
      used: 65,
      resetsAt: NOW + 100 * H,
      lengthS: 168 * H,
      observedAt: NOW,
      returns: [[NOW + 20 * H, 50]],
    });
    expect(poolBlocked(pool([held(), other()]), NOW)).toEqual(["codex 1\u00005h", "codex 1\u00007d"]);
  });

  test("with every account held the pool is full until the first is let go", () => {
    const later = cooling(other(), 44, "quota");
    const [session, week] = poolWindows("codex", pool([held(), later]), NOW);
    expect([session?.used, session?.resetsAt, week?.used, week?.resetsAt]).toEqual([
      100,
      NOW + 20 * H,
      100,
      NOW + 20 * H,
    ]);
  });

  test("other cooldowns count with the use the account reports", () => {
    const expected = poolWindows("codex", pool([held(), other()]), NOW);
    const free = hubAccount("codex 1", [win("5h", 0, 4), win("7d", 0, 140)], both, null);
    const plain = poolWindows("codex", pool([free, other()]), NOW);
    expect(plain.map((w) => w.used)).toEqual([10, 15]);
    for (const account of [
      cooling(free, 20, "transient_rate_limit"), // not a quota limit
      cooling(free, -0.1, "quota"), // its time is past
      cooling(free, null, "quota"), // the hub names no time
      cooling(free, 20, null), // the hub names no reason
      { ...held(), coolingDown: false }, // not cooling down at all
    ]) {
      expect(poolWindows("codex", pool([account, other()]), NOW)).toEqual(plain);
      expect(poolBlocked(pool([account, other()]), NOW)).toEqual([]);
    }
    expect(expected).not.toEqual(plain);
  });

  test("a quota cooldown its spent windows account for blocks only as they do", () => {
    const week = hubAccount("codex 1", [win("7d", 100, 30)], both, null);
    // the hub's retry time at the week's reset, or seconds after it as a live hub has it
    for (const extraS of [0, 29, 60]) {
      const spent = cooling(week, 30 + extraS / H, "quota");
      // the 5h is blocked by the week, the week counts as the 100% it reports
      expect(poolBlocked(pool([spent, other()]), NOW)).toEqual(["codex 1\u00005h"]);
      const [, seven] = poolWindows("codex", pool([spent, other()]), NOW);
      expect([seven?.used, seven?.resetsAt]).toEqual([65, NOW + 65 * H]);
    }
  });

  test("a quota cooldown that outlasts its spent windows holds it in every window until the hub lets it go", () => {
    // its week resets in 2h, but the hub refuses it until the 429's reset 20h away
    const spent = cooling(hubAccount("codex 1", [win("7d", 100, 2)], both, null), 20, "quota");
    expect(poolBlocked(pool([spent, other()]), NOW)).toEqual(["codex 1\u00005h", "codex 1\u00007d"]);
    const [session, week] = poolWindows("codex", pool([spent, other()]), NOW);
    expect(session).toEqual({ name: "5h", used: 60, resetsAt: NOW + 3 * H, lengthS: 5 * H, observedAt: NOW });
    // its week comes back when the hub lets it go, not when the week resets
    expect(week).toEqual({
      name: "7d",
      used: 65,
      resetsAt: NOW + 100 * H,
      lengthS: 168 * H,
      observedAt: NOW,
      returns: [[NOW + 20 * H, 50]],
    });
    // a minute and a second past the reset is no longer that reset
    const later = cooling(hubAccount("codex 1", [win("7d", 100, 30)], both, null), 30 + 61 / H, "quota");
    expect(poolBlocked(pool([later, other()]), NOW)).toEqual(["codex 1\u00005h", "codex 1\u00007d"]);
  });

  test("its line says the hub holds it and the pool counts it as full; other cooldowns say until when and why", () => {
    const words = new Wording("UTC");
    const free = hubAccount("codex 3", [win("7d", 10, 140)], both, null);
    const lines = accountLines(
      pool([held(), cooling(free, 2, "transient_rate_limit"), cooling(free, null, null)]),
      NOW,
      words,
    );
    expect(lines).toEqual([
      "codex 1: 5h 0% resets Fri 15 Jan 12:00 (in 4.0h) | 7d 0% resets Thu 21 Jan 04:00 (in 140.0h); " +
        "held by the hub for a quota limit until Sat 16 Jan 04:00, later than its windows show; counted as full until then",
      "codex 3: 7d 10% resets Thu 21 Jan 04:00 (in 140.0h); cooling down on the hub until Fri 15 Jan 10:00 (transient_rate_limit)",
      "codex 3: 7d 10% resets Thu 21 Jan 04:00 (in 140.0h); cooling down on the hub",
    ]);
  });
});
