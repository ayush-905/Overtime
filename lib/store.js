// What Overtime keeps of its own, as small JSON files in ~/.overtime
// (or $OVERTIME_DIR): your dashboard settings (settings.json), the ones that
// change what the server works out, like the hour your working day starts and
// whether search keeps the conversations' text (prefs.json), and a summary of each past day (history.json), so the activity
// heatmap reaches further back than the transcripts, which Claude Code clears
// after 30 days. Nothing is written anywhere else, and never to a transcript.
// @ts-check
/** @import { DailyTotal, HistoryDay, Prefs, ScopeName } from '../types/api.js' */

import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/** Overtime's folder: $OVERTIME_DIR, else ~/.overtime. */
export const dataDir = () => process.env.OVERTIME_DIR || path.join(os.homedir(), '.overtime');

const DAY = 86_400_000;
const KEEP_DAYS = 400; // a year of heatmap, and a little over

/** @type {Prefs} */
export const DEFAULT_PREFS = { workdayHour: 4, search: true };

/**
 * Settings as the server accepts them: a working day starts between midnight
 * and noon, and search inside conversations is on or off. Anything else keeps `base`.
 * @param {any} [input]
 * @param {Partial<Prefs>} [base]
 * @returns {Prefs}
 */
export function cleanPrefs(input = {}, base = DEFAULT_PREFS) {
  const hour = input?.workdayHour == null || input.workdayHour === '' ? NaN : Number(input.workdayHour);
  return {
    workdayHour:
      Number.isInteger(hour) && hour >= 0 && hour <= 12 ? hour : (base.workdayHour ?? DEFAULT_PREFS.workdayHour),
    search: typeof input?.search === 'boolean' ? input.search : (base.search ?? DEFAULT_PREFS.search),
  };
}

// Dashboard settings are the pages' own saved values, by the name the page keeps
// them under. Where you were last, and whether a browser has synced yet, stay with each browser.
const SETTING_KEY = /^overtime-[a-z0-9-]{1,60}$/;
export const LOCAL_ONLY = ['overtime-page', 'overtime-synced'];
const MAX_VALUE = 200_000;
const MAX_TOTAL = 2_000_000;

/** @param {string} key */
export const isSetting = (key) => SETTING_KEY.test(key) && !LOCAL_ONLY.includes(key);

/**
 * Apply a page's changes to the saved settings: `set` maps a name to its new
 * text, or to null to forget it. Anything that isn't a dashboard setting, or is
 * too big, is left out. Returns the new values and whether anything changed.
 * @param {Record<string, string>} values
 * @param {any} set
 * @returns {{ values: Record<string, string>, changed: boolean, tooBig?: boolean }}
 */
export function applySettings(values, set) {
  const next = { ...values };
  let changed = false;
  for (const [key, value] of Object.entries(set && typeof set === 'object' ? set : {})) {
    if (!isSetting(key)) continue;
    if (value === null) {
      if (key in next) {
        delete next[key];
        changed = true;
      }
    } else if (typeof value === 'string' && value.length <= MAX_VALUE && next[key] !== value) {
      next[key] = value;
      changed = true;
    }
  }
  const size = Object.entries(next).reduce((n, [k, v]) => n + k.length + v.length, 0);
  return size > MAX_TOTAL ? { values, changed: false, tooBig: true } : { values: next, changed };
}

/**
 * A script for the top of a page that puts your saved settings into the
 * browser before anything reads them. The saved ones win. A browser that has
 * synced before then matches the file exactly, so a setting cleared elsewhere
 * is cleared here too; one that hasn't keeps what only it has, and the page
 * sends that to be saved, so opening the dashboard in a new browser loses nothing.
 * @param {{ initialized?: boolean, values?: Record<string, string> }} saved
 */
export function settingsScript(saved) {
  const data = JSON.stringify({ initialized: !!saved.initialized, values: saved.values || {} })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `<script>
    // Your settings, as Overtime keeps them in ~/.overtime/settings.json.
    (() => {
      const saved = ${data};
      window.overtimeSettings = saved;
      if (!saved.initialized) return;
      try {
        const local = ${JSON.stringify(LOCAL_ONLY)};
        const stale = [];
        if (localStorage.getItem('overtime-synced')) {
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (/^overtime-/.test(key) && !local.includes(key) && !(key in saved.values)) stale.push(key);
          }
        }
        for (const key of stale) localStorage.removeItem(key);
        for (const [key, value] of Object.entries(saved.values)) if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
      } catch {}
    })();
  </script>`;
}

/** A day as the history file writes it: 2026-09-24, in local time. @param {number} t */
export function dayKey(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** @param {string} key */
function keyTime(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

// Tokens only ever add up for a day that's over, so fewer than were kept for it
// means some of its transcripts have gone (Claude Code clears old ones, sooner
// when its cleanupPeriodDays is set lower), and what was kept is the truer count.
// Up to 0.6.7, requests a forked session had copied counted twice, so a day kept
// then is compared with them added back, and gives way to the lower, right count.
/** @type {(kept: any, fresh: any) => boolean} */
const lost = (kept, fresh) => !!kept && (fresh.tokens || 0) + (kept.once ? 0 : fresh.copied || 0) < (kept.tokens || 0);

/**
 * Days the transcripts still cover in full replace what was kept for them;
 * older ones keep what was written while they were. `fresh` is, per provider
 * view, the last 30 days as `dailyTotals` gives them, oldest first.
 * @param {any} kept
 * @param {Partial<Record<ScopeName, DailyTotal[]>> | null} fresh
 */
export function mergeHistory(kept, fresh, now = Date.now()) {
  const days = { ...(kept?.days || {}) };
  // The oldest day or two may already have lost transcripts to Claude Code's clean-up,
  // and today isn't over, so only the days in between are written down.
  const settledFrom = now - 28 * DAY;
  const today = dayKey(now);
  let changed = false;
  for (const [scope, list] of Object.entries(fresh || {})) {
    for (const d of list || []) {
      const key = dayKey(d.day);
      if (d.day < settledFrom || key === today) continue;
      const { day, copied, ...rest } = d;
      const values = { ...rest, once: true }; // each request counted once
      const before = days[key]?.[scope];
      if (before && JSON.stringify(before) === JSON.stringify(values)) continue;
      if (lost(before, d)) continue;
      days[key] = { ...days[key], [scope]: values };
      changed = true;
    }
  }
  const cutoff = dayKey(now - KEEP_DAYS * DAY);
  for (const key of Object.keys(days)) {
    if (key < cutoff) {
      delete days[key];
      changed = true;
    }
  }
  return { history: { version: 1, days }, changed };
}

/**
 * Every day on record for one provider view, oldest first: what was kept,
 * with the last 30 days from the transcripts over it, except a past day whose
 * transcripts have partly gone.
 * @param {any} kept
 * @param {Partial<Record<ScopeName, DailyTotal[]>> | null} fresh
 * @param {ScopeName} scope
 * @returns {HistoryDay[]}
 */
export function historyDays(kept, fresh, scope) {
  /** @type {Map<string, HistoryDay>} */
  const byKey = new Map();
  for (const [key, v] of Object.entries(kept?.days || {}))
    if (v[scope]) {
      const { once, ...values } = v[scope];
      byKey.set(key, { day: keyTime(key), .../** @type {Omit<HistoryDay, 'day' | 'kept'>} */ (values), kept: true });
    }
  for (const d of fresh?.[scope] || []) {
    const key = dayKey(d.day);
    if (!lost(kept?.days?.[key]?.[scope], d)) byKey.set(key, d);
  }
  return [...byKey.values()].sort((a, b) => a.day - b.day);
}

export function createStore({ dir = dataDir() } = {}) {
  const pending = new Map(); // name → { value, timer }, waiting to be written
  const saving = new Set(); // writes under way
  const untouchable = new Set(); // files that are there but couldn't be read, so are never written over
  let writes = 0;

  /**
   * A file's contents, or `fallback` when there's no file. One that isn't JSON any
   * more (cut short, or edited by hand) is put aside as `<name>.bad-<time>` first,
   * so starting afresh never writes over it; history.json holds the only record of
   * days older than the transcripts.
   * @param {string} name
   * @param {any} fallback
   */
  async function read(name, fallback) {
    const file = path.join(dir, name);
    let text;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (error) {
      if (/** @type {any} */ (error).code === 'ENOENT') return fallback;
      untouchable.add(name);
      console.error(
        `Couldn't read ${name} in ${dir} (${/** @type {any} */ (error).message}), so Overtime won't save over it.`,
      );
      return fallback;
    }
    try {
      return JSON.parse(text);
    } catch {
      const aside = `${name}.bad-${Date.now()}`;
      try {
        await fsp.rename(file, path.join(dir, aside));
        console.error(`${name} in ${dir} couldn't be read, so it's kept as ${aside} and Overtime starts a new one.`);
      } catch (error) {
        untouchable.add(name);
        console.error(
          `${name} in ${dir} couldn't be read or put aside (${/** @type {any} */ (error).message}), so Overtime won't save over it.`,
        );
      }
      return fallback;
    }
  }

  /** @param {string} name @param {any} value */
  async function saveNow(name, value) {
    if (untouchable.has(name)) return;
    const file = path.join(dir, name);
    // A name of its own each time, so two writes at once never share a half-written file.
    const tmp = `${file}.${process.pid}-${++writes}.tmp`;
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(value));
      await fsp.rename(tmp, file);
    } catch (error) {
      console.error(`Couldn't save ${name} in ${dir}: ${/** @type {any} */ (error).message}`);
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** @param {string} name @param {any} value */
  function save(name, value) {
    const done = saveNow(name, value).finally(() => saving.delete(done));
    saving.add(done);
    return done;
  }

  /** Written a moment later, all at once, so a burst of changes is one write. @param {string} name @param {any} value */
  function write(name, value) {
    clearTimeout(pending.get(name)?.timer);
    const timer = setTimeout(() => {
      pending.delete(name);
      save(name, value);
    }, 1000);
    pending.set(name, { value, timer });
  }

  /** Write whatever is still waiting, now, and finish the writes under way: for when the server stops. */
  function flush() {
    for (const [name, { value, timer }] of pending) {
      clearTimeout(timer);
      save(name, value);
    }
    pending.clear();
    return Promise.all(saving);
  }

  return { dir, read, write, flush };
}
