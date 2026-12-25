// A plan limit that starts over before its time: you used one of Claude's limit
// resets, or Anthropic reset everyone's. The window keeps its end, so it shows in
// Anthropic's % falling, or in work that goes on after a limit hit. Every figure
// here is made up; Sonnet 4.5 costs $3 in and $15 out per million tokens.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createResetLog } from '../lib/early-resets.js';
import { createUsageIndex, estimateLimits, windowUse } from '../lib/limits.js';
import { computeInsights, weeklyDigest } from '../lib/insights.js';
import { scratch, startServer } from './helpers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Math.floor(Date.now() / (10 * MINUTE)) * 10 * MINUTE;
const near = (actual, expected, by = 0.01) =>
  assert.ok(Math.abs(actual - expected) <= by, `${actual} is not about ${expected}`);

/** A request that cost `usd`, `ago` ms before now. */
const spend = (ago, usd) => ({
  type: 'assistant',
  uuid: `line-${ago}`,
  timestamp: new Date(NOW - ago).toISOString(),
  cwd: '/work/bakery',
  message: {
    id: `msg-${ago}`,
    model: 'claude-sonnet-4-5',
    usage: { input_tokens: Math.round((usd / 3) * 1e6), output_tokens: 0 },
  },
});
/** A limit hit, with nothing to fall back on unless `extra` says otherwise. */
const hit = (ago, type, resetsAt, extra = {}) => ({
  type: 'assistant',
  uuid: `hit-${type}-${ago}`,
  timestamp: new Date(NOW - ago).toISOString(),
  message: { id: `hit-${type}-${ago}`, model: '<synthetic>', content: [{ type: 'text', text: 'Limit reached' }] },
  quotaLimits: {
    status: 'rejected',
    rateLimitType: type,
    resetsAt: resetsAt / 1000,
    overageStatus: 'rejected',
    unifiedRateLimitFallbackAvailable: false,
    ...extra,
  },
});

async function indexOf(t, lines) {
  const root = await scratch(t);
  await mkdir(path.join(root, '-work-bakery'), { recursive: true });
  await writeFile(
    path.join(root, '-work-bakery', 'eeeeeeee-0000-4000-8000-000000000001.jsonl'),
    lines.map((x) => `${JSON.stringify(x)}\n`).join(''),
  );
  const index = createUsageIndex({ claudeDir: root });
  await index.scan();
  return index;
}

/** Give the log one reading after another, and the index what it noticed. */
function read(log, index, kind, readings) {
  for (const [ago, pct, resetsAt] of readings) log.note(kind, { pct, resetsAt }, NOW - ago, index);
  index.noteResets(log.list());
}

test("a weekly limit reset: Anthropic's % falls while the window keeps its end, and spend counts from there", async (t) => {
  const resetsAt = NOW + 4 * DAY;
  const index = await indexOf(t, [spend(2 * DAY, 200), spend(DAY, 40), spend(30 * MINUTE, 6), spend(5 * MINUTE, 9)]);
  const log = createResetLog();
  // $240 was 80%, so the limit is $300. The reset came within the last hour, and 5% since is $15.
  read(log, index, 'weekly', [
    [HOUR, 80, resetsAt],
    [0, 5, resetsAt + 40_000], // the time Anthropic gives wobbles a little
  ]);
  const w = windowUse(index, 'weekly', { pct: 5, resetsAt });
  assert.deepEqual(w.earlyResets, [{ at: NOW - 30 * MINUTE, pct: 80 }]);
  near(w.spend.cost, 15);
  near(w.spend.cost / (w.pct / 100), 300);
  // The other window is left as it was.
  assert.equal(windowUse(index, 'session', { pct: 5, resetsAt: NOW + HOUR }).earlyResets, undefined);
});

test('a reset is found by what was spent since, however long Overtime was closed', async (t) => {
  const resetsAt = NOW + 3 * DAY;
  const index = await indexOf(t, [
    spend(3 * DAY, 150),
    spend(40 * HOUR, 30), // still before it
    spend(20 * HOUR, 30),
    spend(10 * HOUR, 45),
  ]);
  const log = createResetLog();
  // Half of a $300 limit at the last reading; two days on it says 25%, which is the last $75.
  read(log, index, 'weekly', [
    [2 * DAY, 50, resetsAt],
    [0, 25, resetsAt],
  ]);
  const w = windowUse(index, 'weekly', { pct: 25, resetsAt });
  assert.deepEqual(w.earlyResets, [{ at: NOW - 20 * HOUR, pct: 50 }]);
  near(w.spend.cost, 75);
});

test('what was noticed survives a restart, and so does the reading to compare the next with', async (t) => {
  const resetsAt = NOW + 4 * DAY;
  const index = await indexOf(t, [spend(2 * DAY, 240), spend(5 * MINUTE, 15)]);
  const first = createResetLog();
  read(first, index, 'weekly', [[HOUR, 80, resetsAt]]);
  const second = createResetLog(JSON.parse(JSON.stringify(first.value())));
  read(second, index, 'weekly', [[0, 5, resetsAt]]);
  assert.equal(second.list().length, 1);
  assert.deepEqual(createResetLog(JSON.parse(JSON.stringify(second.value()))).list(), second.list());
  // A file that isn't what it should be is as good as none.
  for (const bad of [null, [], { last: 3, resets: 'x' }, { last: { weekly: { pct: 'a' } }, resets: [{ kind: 'x' }] }])
    assert.deepEqual(createResetLog(bad).value(), { version: 1, last: {}, resets: [] });
  second.clear();
  assert.deepEqual(second.list(), []);
});

test("a window that ended on time, a small correction, and a fall the work since can't explain aren't resets", async (t) => {
  const index = await indexOf(t, [spend(3 * HOUR, 40), spend(5 * MINUTE, 1)]);
  const noticed = (readings) => {
    const log = createResetLog();
    read(log, index, 'session', readings);
    return log.list().length;
  };
  const end = NOW + HOUR;
  // The next window, with an end of its own.
  assert.equal(
    noticed([
      [HOUR, 90, NOW - 10 * MINUTE],
      [0, 2, NOW + 4 * HOUR],
    ]),
    0,
  );
  assert.equal(
    noticed([
      [HOUR, 40, end],
      [0, 38, end],
    ]),
    0,
  );
  assert.equal(
    noticed([
      [HOUR, 60, end],
      [0, 54, end],
    ]),
    0,
  );
  // The same reading again (the answer is kept for a minute) and one with no window running say nothing new.
  const log = createResetLog();
  assert.equal(log.note('session', { pct: 60, resetsAt: end }, NOW, index), true);
  assert.equal(log.note('session', { pct: 60, resetsAt: end }, NOW, index), false);
  assert.equal(log.note('session', { pct: 0, resetsAt: null }, NOW + 1, index), false);
});

test('with only the transcripts to go by, work after a limit hit means it was reset', async (t) => {
  const end = NOW + 2 * HOUR;
  // $60 hit the limit an hour ago; then a reset, and $15 more since.
  const index = await indexOf(t, [
    spend(150 * MINUTE, 60),
    hit(HOUR, 'five_hour', end),
    hit(HOUR - 5000, 'five_hour', end), // a retry
    spend(40 * MINUTE, 5),
    spend(10 * MINUTE, 10),
  ]);
  const { session } = estimateLimits(index, NOW);
  assert.deepEqual([session.limited, session.pct, session.resetsAt], [false, 25, end]);
  assert.deepEqual(session.earlyResets, [{ at: NOW - 40 * MINUTE, pct: 100 }]);
  near(session.used, 15);
  near(session.capacity, 60);
  // The windows' card: one hit, locked out for the 20 minutes it was, and the most it held.
  const { windows } = computeInsights({ index: index.scope('claude'), agents: new Map(), now: NOW });
  assert.equal(windows.hits, 1);
  assert.equal(Math.round(windows.lockedMs / MINUTE), 20);
  near(windows.windows.at(-1).cost, 75);
  near(windows.windows.at(-1).early.peak, 60);
});

test('a hit you can work past, or that nothing followed, still holds until its time', async (t) => {
  const end = NOW + 2 * HOUR;
  const limited = async (lines) => estimateLimits(await indexOf(t, lines), NOW).session.limited;
  const before = spend(150 * MINUTE, 60);
  const after = spend(10 * MINUTE, 10);
  assert.equal(await limited([before, hit(HOUR, 'five_hour', end)]), true);
  // A reply that was already on its way.
  assert.equal(await limited([before, hit(HOUR, 'five_hour', end), spend(HOUR - 2 * MINUTE, 1)]), true);
  // Extra usage, or another model to fall back on.
  assert.equal(await limited([before, hit(HOUR, 'five_hour', end, { overageStatus: 'allowed' }), after]), true);
  assert.equal(
    await limited([before, hit(HOUR, 'five_hour', end, { unifiedRateLimitFallbackAvailable: true }), after]),
    true,
  );
});

test('a reset used before the limit was hit is left out of how much a window holds', async (t) => {
  const end = NOW - 6 * HOUR;
  const at = (h) => NOW - end + 5 * HOUR - h * HOUR; // hours into the window
  const index = await indexOf(t, [spend(at(0.5), 40), spend(at(2), 60), hit(at(3), 'five_hour', end)]);
  near(estimateLimits(index, NOW).session.capacity, 100);
  index.noteResets([{ kind: 'session', resetsAt: end, at: NOW - at(1.5), pct: 66 }]);
  near(estimateLimits(index, NOW).session.capacity, 60);
});

test('the same reset seen both ways counts once, and hitting the limit again after it is a second hit', async (t) => {
  const end = NOW + HOUR;
  const index = await indexOf(t, [
    spend(3 * HOUR, 60),
    hit(150 * MINUTE, 'five_hour', end),
    spend(2 * HOUR, 20),
    spend(HOUR, 40),
    hit(30 * MINUTE, 'five_hour', end),
  ]);
  const log = createResetLog();
  read(log, index, 'session', [
    [170 * MINUTE, 95, end],
    [130 * MINUTE, 0, end],
  ]);
  assert.deepEqual(
    index.earlyResets().map((r) => [r.at, r.pct]),
    [[NOW - 130 * MINUTE, 100]],
  );
  const { session } = estimateLimits(index, NOW);
  assert.deepEqual([session.limited, session.pct], [true, 100]);
  const { windows } = computeInsights({ index: index.scope('claude'), agents: new Map(), now: NOW });
  assert.equal(windows.hits, 2);
  // 20 minutes the first time, and the last half hour.
  assert.equal(Math.round(windows.lockedMs / MINUTE), 50);
  const week = [0, 1].map((ago) => weeklyDigest(index, new Map(), NOW, ago).hits.claude);
  assert.equal(week[0] + week[1], 2);
});

/**
 * What the server needs to ask for the exact numbers without leaving the machine:
 * a test login, a Keychain with nothing in it, and an Anthropic that answers from
 * a file (and refuses any other address). `answer` sets what it says.
 */
async function fakeAnthropic(t, dir) {
  const bin = path.join(dir, 'bin');
  const config = path.join(dir, 'claude-config');
  const file = path.join(dir, 'usage.json');
  const stub = path.join(dir, 'fetch.mjs');
  await Promise.all([mkdir(bin), mkdir(config)]);
  await writeFile(path.join(bin, 'security'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await writeFile(
    path.join(config, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'test-token', refreshToken: 'x', expiresAt: NOW + DAY } }),
  );
  await writeFile(
    stub,
    `import { readFileSync } from 'node:fs';
globalThis.fetch = async (url) => {
  if (String(url) !== 'https://api.anthropic.com/api/oauth/usage') throw new Error('not in a test: ' + url);
  return new Response(readFileSync(${JSON.stringify(file)}, 'utf8'));
};
`,
  );
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: config,
    NODE_OPTIONS: `--import=${pathToFileURL(stub)}`,
  };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
  }
  return { answer: (body) => writeFile(file, JSON.stringify(body)) };
}

test('/api/limits/exact counts a window from its reset, one used while Overtime was closed too', async (t) => {
  const dir = await scratch(t);
  const anthropic = await fakeAnthropic(t, dir);
  const file = path.join(dir, 'claude', '-work-bakery', 'eeeeeeee-0000-4000-8000-000000000001.jsonl');
  await mkdir(path.dirname(file), { recursive: true });
  await Promise.all(['codex', 'pi'].map((d) => mkdir(path.join(dir, d))));
  await writeFile(file, `${JSON.stringify(spend(DAY, 240))}\n`);
  const resets_at = new Date(NOW + 4 * DAY).toISOString();

  /** Start the server, ask once it has read the transcripts, and stop it again. */
  const ask = async () => {
    const { child, port } = await startServer(t, dir, 0);
    const call = (where, method = 'GET') =>
      fetch(`http://127.0.0.1:${port}${where}`, { method, headers: { 'X-Overtime': '1' } }).then((r) => r.json());
    for (let i = 0; i < 100 && !(await call('/api/sessions')).sessions; i++)
      await new Promise((r) => setTimeout(r, 50));
    const exact = await call('/api/limits/exact', 'POST');
    child.kill();
    await new Promise((r) => child.once('exit', r));
    return exact.weekly;
  };

  await anthropic.answer({ seven_day: { utilization: 80, resets_at } });
  const before = await ask();
  assert.deepEqual([before.pct, before.earlyResets], [80, undefined]);
  near(before.spend.cost, 240);

  // Closed: a reset, then $15 of work, which is 5% of $300.
  const line = spend(DAY + 1, 15);
  line.timestamp = new Date().toISOString();
  await appendFile(file, `${JSON.stringify(line)}\n`);
  await anthropic.answer({ seven_day: { utilization: 5, resets_at } });
  const after = await ask();
  assert.deepEqual([after.pct, after.earlyResets], [5, [{ at: Date.parse(line.timestamp), pct: 80 }]]);
  near(after.spend.cost, 15);
  const kept = JSON.parse(await readFile(path.join(dir, 'data', 'limit-resets.json'), 'utf8'));
  assert.deepEqual([kept.resets.length, kept.last.weekly.pct], [1, 5]);
});
