// A limit that a reset started over before its time: its size and forecast, the
// day's share, its chart, the 5-hour windows and the alerts all go by what came
// after the reset. Every figure is made up, on London's clock.

import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { checkLimits, loadMemory, readAlertPrefs } from './alerts';
import { isActive, claudeWindow, dailyShare, windowsModel, type WindowPlan } from './usage';
import { limitInfo, quotaItems, type LimitsInput } from './limits';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.parse('2026-03-04T15:00:00.000Z'); // a Wednesday
const weekEnd = now + 4 * DAY;
const sessionEnd = now + 2 * HOUR;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});
beforeEach(() => {
  vi.setSystemTime(now);
  localStorage.clear();
  loadMemory();
});
afterAll(() => vi.useRealTimers());

type Window = NonNullable<NonNullable<LimitsInput['exact']>['weekly']>;
const input = ({
  session = { pct: 0, resetsAt: null },
  weekly = { pct: 0, resetsAt: null },
  at = now,
  fine = [],
  hourly = [],
  today = 15,
}: {
  session?: Window;
  weekly?: Window;
  at?: number;
  fine?: number[];
  hourly?: number[];
  today?: number;
}): LimitsInput => ({
  now: at,
  limits: {
    session: { active: true, start: null, resetsAt: null, limited: false, used: 0, pct: null, capacity: null },
    weekly: { resetsAt: null, limited: false, used: 0, pct: null, capacity: null },
    rates: { cost30m: 0, cost24h: 40, cost7d: 210 }, // $30 a day
    usage: {
      fine: { from: at - fine.length * 5 * MIN, step: 5 * MIN, costs: fine },
      hourly: { from: at - hourly.length * HOUR, step: HOUR, costs: hourly },
    },
    spend: { today: { cost: today } },
  } as never,
  exactOn: true,
  exact: { status: 'ok', fetchedAt: at, session, weekly },
  codexRecorded: null,
  codexExactOn: false,
  codexExact: null,
});
const info = (inp: LimitsInput, kind: 'session' | 'weekly' = 'weekly') => {
  const i = limitInfo(inp, kind);
  if (!isActive(i)) throw new Error('no window');
  return i;
};

// A $300 weekly limit, reset an hour ago at 80%; $15 since then is 5%.
const weekly = { pct: 5, resetsAt: weekEnd, spend: { cost: 15 }, earlyResets: [{ at: now - HOUR, pct: 80 }] };

describe('a limit that was reset early', () => {
  test("its size, its forecast and the day's share go by what came after", () => {
    const inp = input({ weekly });
    const w = info(inp);
    expect(w.size).toBeCloseTo(300);
    // $30 a day for 4 days is 40% more.
    expect(w.outlook?.projected).toBeCloseTo(45);
    const share = dailyShare(w, inp);
    if (!share || share.resetsToday) throw new Error('no share');
    // All of the 100% it went back to, over the 4 days and an hour since.
    expect(share.usedToday).toBeCloseTo(5);
    expect(share.share).toBeCloseTo(100 / (4 + 1 / 24));
  });

  test('its chart climbs to what it was at, drops to nothing at the reset, and climbs again', () => {
    // 3 days at $10 an hour for the first day only, then $15 in the hour since the reset.
    const hourly = [...Array(24).fill(10), ...Array(47).fill(0), 15];
    const drawn = claudeWindow(input({ weekly, hourly }), 'weekly');
    if (!drawn || !('chart' in drawn)) throw new Error('no chart');
    const { points, nowValue } = drawn.chart;
    expect(points[0]).toEqual([weekEnd - 7 * DAY, 0]);
    const drop = points.findIndex(([t, v]) => t === now - HOUR && v === 0);
    expect(points[drop - 1]).toEqual([now - HOUR, 80]);
    expect(points.at(-1)).toEqual([now, 5]);
    expect(nowValue).toBe(5);
    // Time only goes forward along the line, and it never passes what was used.
    expect(points.every(([t], i) => !i || t >= points[i - 1][0])).toBe(true);
    expect(Math.max(...points.map(([, v]) => v))).toBe(80);
    expect(drawn.sub).toContain('reset early 2:00pm');
  });

  test('a 5-hour window is as full as it got between resets, and you were out only until the reset', () => {
    const start = now - 30 * HOUR;
    const plan = {
      since: now - 6 * DAY,
      windows: [
        // $60 fills it. It was hit, reset 20 minutes later, and $40 more went in.
        {
          start,
          end: start + 5 * HOUR,
          cost: 100,
          hitAt: start + 2 * HOUR,
          early: {
            at: [start + 2 * HOUR + 20 * MIN],
            peak: 60,
            outs: [[start + 2 * HOUR, start + 2 * HOUR + 20 * MIN]],
          },
        },
        // Never hit, but reset part way: $45 and then $30.
        {
          start: start + 6 * HOUR,
          end: start + 11 * HOUR,
          cost: 75,
          hitAt: null,
          early: { at: [start + 8 * HOUR], peak: 45, outs: [] },
        },
      ],
      perDay: 1,
      today: 0,
      hits: 1,
      lockedMs: 20 * MIN,
      plan: null,
    } as WindowPlan;
    const inp = input({});
    inp.limits!.session.capacity = 60;
    const m = windowsModel(plan, null, inp);
    expect(m.cap).toBe(60); // not the $75 that went through the second
    const blocks = m.columns.flatMap((c) => c.blocks);
    const tips = [...new Set(blocks.map((b) => b.tip))];
    expect(tips[0]).toMatch(/≈ \$100.* · about 100% full · limit hit at 11:00am, 20m out · reset early at 11:20am$/);
    expect(tips[1]).toMatch(/≈ \$75.* · about 75% full · reset early at 5:00pm$/);
    const out = blocks.filter((b) => b.color.startsWith('repeating'));
    expect(out.map((b) => b.to - b.from)).toEqual([20 * MIN]);
  });
});

describe('alerts after a reset', () => {
  const prefs = { ...readAlertPrefs(), limits: true, reset: true, pace: false, budget: false };
  const titles = (at: number, pct: number, earlyResets?: { at: number; pct: number }[]) => {
    vi.setSystemTime(at);
    const session = { pct, resetsAt: sessionEnd, spend: { cost: 1 }, ...(earlyResets && { earlyResets }) };
    return checkLimits(prefs, quotaItems(input({ session, at }), 'claude'), null, at).map((a) => a.title);
  };

  test('the same window is said again once it fills up again, and each mark still only once', () => {
    expect(titles(now - 60 * MIN, 100)).toEqual(["You've hit the Claude Code 5-hour limit"]);
    expect(titles(now - 50 * MIN, 100)).toEqual([]);
    const early = [{ at: now - 45 * MIN, pct: 100 }];
    expect(titles(now - 40 * MIN, 5, early)).toEqual(['Your Claude Code 5-hour limit has reset early']);
    expect(titles(now - 30 * MIN, 40, early)).toEqual([]);
    expect(titles(now - 20 * MIN, 85, early)).toEqual(['Claude Code 5-hour limit 85% used']);
    expect(titles(now - 10 * MIN, 86, early)).toEqual([]);
    expect(titles(now, 100, early)).toEqual(["You've hit the Claude Code 5-hour limit"]);
    // And when its time does come, that's one reset, not two.
    expect(titles(sessionEnd + MIN, 0)).toEqual(['Your Claude Code 5-hour limit has reset']);
  });

  test("a reset you didn't need, or one found long after, isn't worth a chime", () => {
    expect(titles(now - 60 * MIN, 50)).toEqual([]);
    expect(titles(now - 50 * MIN, 2, [{ at: now - 55 * MIN, pct: 50 }])).toEqual([]);
    expect(titles(now - 40 * MIN, 95, [{ at: now - 55 * MIN, pct: 50 }])).toHaveLength(1);
    const both = [
      { at: now - 55 * MIN, pct: 50 },
      { at: now - 39 * MIN, pct: 95 },
    ];
    expect(titles(now, 3, both)).toEqual([]);
  });
});
