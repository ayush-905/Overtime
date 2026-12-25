// Work written in more than one transcript counts once: forks and side chats start
// with a copy of the conversation so far, and a session that moves folder is
// written again there. Every word and id here is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createUsageIndex } from '../lib/usage-index.js';
import { spendSummary } from '../lib/limits.js';
import { computeInsights, sessionDetail, sessionList, turnDetail } from '../lib/insights.js';
import { scratch } from './helpers.js';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const NOON = new Date(new Date().setHours(12, 0, 0, 0)).getTime();
const NOW = NOON + 3_600_000;
const pause = () => new Promise((done) => setTimeout(done, 15)); // so one file is older than the next

/** One conversation's lines, as `session` writes them; `n` numbers its messages. */
const lines = {
  ask: (session, n, text, cwd = '/work/shop') => ({
    type: 'user',
    uuid: `ask-${n}`,
    sessionId: session,
    timestamp: new Date(NOON + n * 60_000).toISOString(),
    origin: { kind: 'human' },
    cwd,
    message: { content: text },
  }),
  // $0.03 at Sonnet 4.5's prices ($3 in, $15 out per million): 5,000 in, 1,000 out.
  reply: (session, n, content = [{ type: 'text', text: `Reply ${n}` }]) => ({
    type: 'assistant',
    uuid: `line-${n}`,
    sessionId: session,
    timestamp: new Date(NOON + n * 60_000 + 20_000).toISOString(),
    message: {
      id: `msg-${n}`,
      model: 'claude-sonnet-4-5',
      usage: { input_tokens: 5000, output_tokens: 1000 },
      content,
    },
  }),
  edit: (n) => [
    {
      type: 'tool_use',
      id: `call-${n}`,
      name: 'Edit',
      input: { file_path: '/work/shop/a.txt', old_string: 'x', new_string: 'y\nz' },
    },
  ],
  done: (session, n) => ({
    type: 'user',
    uuid: `done-${n}`,
    sessionId: session,
    timestamp: new Date(NOON + n * 60_000 + 25_000).toISOString(),
    message: { content: [{ type: 'tool_result', tool_use_id: `call-${n}`, content: 'ok' }] },
  }),
  compact: (session, n) => ({
    type: 'system',
    subtype: 'compact_boundary',
    uuid: `compact-${n}`,
    sessionId: session,
    timestamp: new Date(NOON + n * 60_000 + 40_000).toISOString(),
    compactMetadata: { trigger: 'manual', preTokens: 1000 },
  }),
};

/** The first three messages of a session, one with an edit, and a compaction. */
const start = (session, cwd) => [
  lines.ask(session, 1, 'Make the shop page faster', cwd),
  lines.reply(session, 1),
  lines.ask(session, 2, 'Now change the heading', cwd),
  lines.reply(session, 2, lines.edit(2)),
  lines.done(session, 2),
  lines.compact(session, 2),
];

async function setup(t) {
  const root = await scratch(t);
  const write = async (project, id, list) => {
    const file = path.join(root, project, `${id}.jsonl`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${list.map((x) => JSON.stringify(x)).join('\n')}\n`);
    await pause();
    return file;
  };
  const index = createUsageIndex({ claudeDir: root });
  return { root, write, index };
}

const cents = (usd) => Math.round(usd * 100);
const totals = (index) => ({
  requests: index.events().length,
  cents: cents(spendSummary(index, NOW).today.cost),
  asked: index.prompts().filter((p) => p[2] === 'human').length,
  calls: index.calls().length,
  edits: index.edits().length,
  compactions: index.compactions().length,
});

for (const [name, as] of [
  ['its copied lines naming the first session', A],
  ['its copied lines renamed to its own', B],
])
  test(`a fork, ${name}, counts only what came after it`, async (t) => {
    const { write, index } = await setup(t);
    await write('-work-shop', A, [...start(A), lines.ask(A, 5, 'Carry on here'), lines.reply(A, 5)]);
    await write('-work-shop', B, [...start(as), lines.ask(B, 7, 'Try another way'), lines.reply(B, 7)]);
    await index.scan();
    // Two requests shared, and one more in each.
    assert.deepEqual(totals(index), { requests: 4, cents: 12, asked: 4, calls: 1, edits: 1, compactions: 1 });
    const first = sessionDetail(index, A);
    const fork = sessionDetail(index, B);
    assert.deepEqual(
      [first, fork].map((d) => [cents(d.cost), d.messages.count, d.tools.calls, d.lines.added, d.compactions]),
      [
        [9, 3, 1, 2, 1],
        [3, 1, 0, 0, 0],
      ],
    );
    assert.equal(fork.firstAt, NOON + 7 * 60_000);
    assert.equal(turnDetail(index, B, NOW).text, 'Try another way');
    // The lists and the cards built on it add up to the same.
    const list = sessionList(index, new Map(), NOW);
    assert.equal(cents(list.reduce((n, s) => n + s.days.reduce((m, d) => m + d.cost, 0), 0)), 12);
    assert.equal(list.find((s) => s.id === B).startedAt, NOON + 7 * 60_000);
    const today = computeInsights({ index, agents: new Map(), now: NOW }).daily.at(-1);
    assert.deepEqual([cents(today.cost), today.tokens, today.copied, today.messages], [12, 24_000, 12_000, 4]);
  });

test('a fork of a fork: each request belongs to the session it was made in', async (t) => {
  const { write, index } = await setup(t);
  await write('-work-shop', A, start(A));
  await write('-work-shop', B, [...start(A), lines.ask(B, 5, 'Second'), lines.reply(B, 5)]);
  await write('-work-shop', C, [
    ...start(A),
    lines.ask(B, 5, 'Second'),
    lines.reply(B, 5),
    lines.ask(C, 7, 'Third'),
    lines.reply(C, 7),
  ]);
  await index.scan();
  assert.equal(totals(index).requests, 4);
  assert.deepEqual(
    [A, B, C].map((id) => cents(sessionDetail(index, id).cost)),
    [6, 3, 3],
  );
});

test('a session that moved folder is one session, under the folder it went on in', async (t) => {
  const { write, index } = await setup(t);
  await write('-work-shop-worktree', A, start(A, '/work/shop-worktree'));
  await write('-work-shop', A, [...start(A, '/work/shop'), lines.ask(A, 5, 'Carry on here'), lines.reply(A, 5)]);
  await index.scan();
  assert.deepEqual(totals(index), { requests: 3, cents: 9, asked: 3, calls: 1, edits: 1, compactions: 1 });
  assert.deepEqual(
    index.sessions().map((s) => [s.id, s.project, s.firstAt]),
    [[A, 'shop', NOON + 60_000]],
  );
  const d = sessionDetail(index, A);
  assert.deepEqual([cents(d.cost), d.messages.count, d.project], [9, 3, 'shop']);
  assert.equal(index.search('heading').total, 1);
});

test("a fork's copies of the first session's subagents aren't its own", async (t) => {
  const { write, index } = await setup(t);
  const sub = [{ ...lines.reply(A, 3), isSidechain: true }];
  await write('-work-shop', A, start(A));
  await write(path.join('-work-shop', A, 'subagents'), 'agent-1', sub);
  await write('-work-shop', B, [...start(A), lines.ask(B, 7, 'Try another way'), lines.reply(B, 7)]);
  await write(path.join('-work-shop', B, 'subagents'), 'agent-1', sub);
  await index.scan();
  assert.deepEqual(
    [A, B].map((id) => [cents(sessionDetail(index, id).cost), sessionDetail(index, id).subagents.count]),
    [
      [9, 1],
      [3, 0],
    ],
  );
});

test("when the first session's transcript goes, the fork's copy counts instead of nothing", async (t) => {
  const { write, index } = await setup(t);
  const first = await write('-work-shop', A, start(A));
  const fork = await write('-work-shop', B, [...start(A), lines.ask(B, 7, 'Try another way'), lines.reply(B, 7)]);
  await index.scan();
  assert.equal(cents(sessionDetail(index, B).cost), 3);
  await rm(first);
  await index.scan();
  assert.equal(totals(index).requests, 3);
  assert.equal(cents(sessionDetail(index, B).cost), 9);
  // New lines go on being read as they come.
  await appendFile(fork, `${JSON.stringify(lines.reply(B, 9))}\n`);
  await index.scan();
  assert.equal(totals(index).requests, 4);
});
