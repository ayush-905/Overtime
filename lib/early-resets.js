// Limits that started over before their time: you used one of Claude's limit
// resets, or Anthropic reset everyone's. The window keeps its usual end, so nothing
// says so outright, but what you spent before no longer counts against it. It shows
// in two ways:
//  - Anthropic's % for a window falls while its reset time stays the same (readings
//    are kept, so one that happened while Overtime was closed is noticed too);
//  - you hit a limit with nothing to fall back on, and work went on before it was
//    due to reset. That's all there is to go by with the exact numbers off.
// @ts-check
/** @import { EarlyReset, ExactWindow } from '../types/api.js' */

const MINUTE = 60_000;
const SAME_WINDOW_MS = 10 * MINUTE; // a window's reset time wobbles a little from reading to reading
const IN_FLIGHT_MS = 5 * MINUTE; // replies already on their way when the limit was hit
const MIN_FALL = 3; // points; less can be rounding
const KEEP_MS = 35 * 86_400_000; // longer than the transcripts are read back

/**
 * One that happened: in which window (by when that was due to reset), and when.
 * `pct` is how much had been used just before.
 * @typedef {EarlyReset & { kind: 'session' | 'weekly', resetsAt: number }} Reset
 * @typedef {{ resetsAt: number, pct: number, seenAt: number }} Reading
 */

const LENGTH = { session: 5 * 60 * MINUTE, weekly: 7 * 86_400_000 };
const sameWindow = (/** @type {number} */ a, /** @type {number} */ b) => Math.abs(a - b) < SAME_WINDOW_MS;

/** The plan window a limit hit is about; null for one model's own limit, which other models carry on past. */
export const kindOfHit = (/** @type {string} */ type) =>
  type === 'five_hour' ? 'session' : type === 'seven_day' ? 'weekly' : null;

/** The early resets of the window due to reset at `resetsAt`, oldest first. @returns {EarlyReset[]} */
export const resetsOf = (
  /** @type {Reset[]} */ list,
  /** @type {string | null} */ kind,
  /** @type {number} */ resetsAt,
) => list.filter((r) => r.kind === kind && sameWindow(r.resetsAt, resetsAt)).map(({ at, pct }) => ({ at, pct }));

/** The early resets that happened between two times, oldest first. @returns {EarlyReset[]} */
export const resetsBetween = (
  /** @type {Reset[]} */ list,
  /** @type {string} */ kind,
  /** @type {number} */ start,
  /** @type {number} */ end,
) => list.filter((r) => r.kind === kind && r.at > start && r.at < end).map(({ at, pct }) => ({ at, pct }));

/**
 * The ones that show in the transcripts alone: work that went on after a hit you
 * couldn't have worked past (`h.locked`). Each has the stretch it was found in.
 * @param {any[]} events sorted by time, as the usage index keeps them
 * @param {{ t: number, type: string, resetsAt: number, locked?: boolean }[]} hits sorted by time
 * @returns {(Reset & { hitAt: number, until: number })[]}
 */
function afterHits(events, hits) {
  const out = [];
  hits.forEach((h, i) => {
    const kind = kindOfHit(h.type);
    if (!kind || !h.locked) return;
    const again = hits.slice(i + 1).find((x) => x.type === h.type && sameWindow(x.resetsAt, h.resetsAt));
    const until = again ? again.t : h.resetsAt;
    if (until - h.t <= IN_FLIGHT_MS) return;
    const worked = events.filter((e) => e[0] > h.t && e[0] < until);
    if (!worked.some((e) => e[0] > h.t + IN_FLIGHT_MS)) return;
    // Its first request after the hit; one that was only still arriving costs next to nothing.
    out.push({ kind, resetsAt: h.resetsAt, at: worked[0][0], pct: 100, hitAt: h.t, until });
  });
  return out;
}

/**
 * Every early reset known: the ones seen in Anthropic's numbers, and those the
 * transcripts show that weren't.
 * @param {Reset[]} noted
 * @returns {Reset[]}
 */
export function earlyResets(events, hits, noted) {
  const missed = afterHits(events, hits).filter(
    (r) =>
      !noted.some((n) => n.kind === r.kind && sameWindow(n.resetsAt, r.resetsAt) && n.at > r.hitAt && n.at <= r.until),
  );
  return [...noted, ...missed.map(({ kind, resetsAt, at, pct }) => ({ kind, resetsAt, at, pct }))].sort(
    (a, b) => a.at - b.at,
  );
}

const costOf = (/** @type {any[]} */ events) => events.reduce((n, e) => n + e[1], 0);

/**
 * The early resets seen in Anthropic's numbers, and the last reading of each
 * window to compare the next with. `saved` is what `value()` gave last time.
 * @param {any} [saved]
 */
export function createResetLog(saved) {
  /** @type {Partial<Record<'session' | 'weekly', Reading>>} */
  let last = {};
  /** @type {Reset[]} */
  let list = [];
  for (const kind of /** @type {const} */ (['session', 'weekly'])) {
    const r = saved?.last?.[kind];
    if ([r?.resetsAt, r?.pct, r?.seenAt].every(Number.isFinite)) last[kind] = r;
  }
  if (Array.isArray(saved?.resets))
    list = saved.resets.filter(
      (r) => r && (r.kind === 'session' || r.kind === 'weekly') && [r.resetsAt, r.at, r.pct].every(Number.isFinite),
    );

  /**
   * When it started over, between the last reading and this one: as far back as
   * the spend that the new % stands for, by what 1% cost before. Null when the
   * fall can't be a reset: far more is still used than the work since explains.
   * @param {Reading} before
   * @param {Reading} now
   * @returns {EarlyReset | null}
   */
  function between(kind, before, now, index) {
    const events = index.events();
    const start = Math.max(before.resetsAt - LENGTH[kind], ...resetsOf(list, kind, before.resetsAt).map((r) => r.at));
    // A limit hit since then came before the reset.
    const hit = index
      .hits()
      .filter((h) => kindOfHit(h.type) === kind && sameWindow(h.resetsAt, before.resetsAt))
      .filter((h) => h.t > before.seenAt && h.t <= now.seenAt)
      .pop();
    const from = hit ? hit.t : before.seenAt;
    const perPoint = costOf(events.filter((e) => e[0] >= start && e[0] <= before.seenAt)) / before.pct;
    const since = events.filter((e) => e[0] > from && e[0] <= now.seenAt);
    const explained = perPoint > 0 ? costOf(since) / perPoint : 0;
    if (now.pct > Math.max(before.pct / 2, explained * 1.5 + MIN_FALL)) return null;
    let left = now.pct * perPoint;
    let at = now.pct > 0 ? from + 1 : now.seenAt;
    for (let i = since.length - 1; i >= 0 && left > 0; i--) {
      left -= since[i][1];
      if (left <= 0) at = since[i][0];
    }
    return { at, pct: hit ? 100 : before.pct };
  }

  return {
    /**
     * Compare a new reading of a window with the last. True when there's something
     * new to save.
     * @param {'session' | 'weekly'} kind
     * @param {ExactWindow | null} w
     * @param {number} seenAt when Anthropic gave it
     * @param {any} index Claude Code's usage index
     */
    note(kind, w, seenAt, index) {
      // No window running, or nothing read yet to compare the spend with: wait for the next one.
      if (!w?.resetsAt || !index.ready()) return false;
      const before = last[kind];
      if (before && seenAt <= before.seenAt) return false;
      const now = { resetsAt: w.resetsAt, pct: w.pct, seenAt };
      if (before && sameWindow(before.resetsAt, now.resetsAt) && before.pct - now.pct >= MIN_FALL) {
        const reset = between(kind, before, now, index);
        if (reset)
          list = [...list.filter((r) => r.at > seenAt - KEEP_MS), { kind, resetsAt: before.resetsAt, ...reset }];
      }
      last[kind] = now;
      return true;
    },
    list: () => list,
    value: () => ({ version: 1, last, resets: list }),
    clear() {
      last = {};
      list = [];
    },
  };
}
