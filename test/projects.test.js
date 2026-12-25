// A Claude project's threads on this Mac: what you type in the project arrives
// wrapped as <wake>, and what its coordinator says as <relay>. The shapes follow
// the real ones; every word is made up.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createFeed, view } from '../lib/agents.js';
import { createWatcher } from '../lib/watcher.js';
import { createUsageIndex } from '../lib/usage-index.js';
import { projectMessage } from '../lib/claude-usage.js';
import { sessionDetail, turnDetail } from '../lib/insights.js';
import { scratch } from './helpers.js';

const ID = 'dddddddd-0000-4000-8000-000000000001';
const START = Date.now() - 20 * 60_000;
const at = (s) => new Date(START + s * 1000).toISOString();
const HUMAN = { origin: { kind: 'human' } };
const RELAYED = { origin: { kind: 'task-notification', subkind: 'projects-relay' } };

const wake = (text, { from = 'human', before = '' } = {}) =>
  `<wake reason="mention" current-time="${at(0)}">
  <project id="chan_kettle" type="project">
    <thread ts="cmsg_1">${before}
      <message trigger="true" from="${from}" trust="principal" id="cmsg_2" mention="true">${text}</message>
    </thread>
  </project>
</wake>
`;
const relay = (note, reason = '') =>
  `<relay from="coordinator" session="session_1" current-time="${at(0)}"${reason}>
  The messages below are picked by the coordinator session and not necessarily consecutive.
  <cited id="cmsg_0" author="user" where="timeline">
      an older message
  </cited>
  The note below was written by the coordinator session, a Claude session, not by your user.
  <note>
      ${note}
  </note>
</relay>`;
const user = (s, content, extra = {}) => ({
  type: 'user',
  uuid: `u${s}-project`,
  sessionId: ID,
  timestamp: at(s),
  cwd: '/work/kettle',
  message: { role: 'user', content },
  ...extra,
});
const reply = (s, text) => ({
  type: 'assistant',
  uuid: `r${s}-project`,
  sessionId: ID,
  timestamp: at(s),
  cwd: '/work/kettle',
  message: {
    id: `msg-${s}`,
    model: 'claude-sonnet-4-5',
    stop_reason: 'end_turn',
    usage: { input_tokens: 5000, output_tokens: 1000 },
    content: [{ type: 'text', text }],
  },
});

/** One thread's lines, as the history and the live view read them. */
async function read(t, list) {
  const root = await scratch(t);
  const file = path.join(root, '-work-kettle', `${ID}.jsonl`);
  await mkdir(path.dirname(file), { recursive: true });
  const write = (more) => appendFile(file, more.map((x) => `${JSON.stringify(x)}\n`).join(''));
  await writeFile(file, '');
  await write(list);
  const index = createUsageIndex({ claudeDir: root });
  await index.scan();
  const watcher = createWatcher({ claudeDir: root, feed: createFeed() });
  await watcher.discover();
  return { index, live: () => view(watcher.agents.get(ID), Date.now()) };
}

test('what you type in a project counts as your message, and the search finds it', async (t) => {
  const { index, live } = await read(t, [
    user(0, relay('Check the kettle&apos;s boil time. Read only.', ' reason="spawn"'), { ...RELAYED, isMeta: true }),
    user(1, wake('Why does it take &lt;4 minutes&gt; to boil?'), HUMAN),
    reply(20, 'It heats two litres.'),
    user(60, relay('Good work. Now measure the lid.'), RELAYED),
    reply(90, 'The lid is 12 cm.'),
    user(200, wake('Thanks, now write it up'), HUMAN),
    reply(230, 'Written.'),
  ]);
  const d = sessionDetail(index, ID);
  assert.deepEqual(
    d.messages.list.map((m) => m.text),
    ['Thanks, now write it up', 'Why does it take <4 minutes> to boil?'],
  );
  assert.equal(d.messages.count, 2);
  assert.equal(d.title, 'Why does it take <4 minutes> to boil?');
  // The coordinator's follow-up sets the agent going again, without being a message of yours.
  assert.deepEqual(
    index.prompts().map((p) => p[2]),
    ['human', 'other', 'human'],
  );
  assert.equal(index.search('litres').total, 1);
  assert.equal(index.search('"to boil"').total, 1);
  assert.equal(index.search('coordinator').total, 0);
  assert.equal(turnDetail(index, ID, START + 210_000).text, 'Thanks, now write it up');
  // The live view says the same.
  assert.deepEqual([live().turns, live().title, live().needsYou], [2, d.title, 'turn']);
});

test("a thread you only said okay to is named by its coordinator's brief", async (t) => {
  const { index, live } = await read(t, [
    user(0, relay('Check the boil time of the kettle.', ' reason="spawn"'), { ...RELAYED, isMeta: true }),
    user(1, wake('okay'), HUMAN),
    reply(20, 'Three minutes.'),
  ]);
  assert.equal(sessionDetail(index, ID).messages.list[0].text, 'okay');
  assert.equal(index.sessions()[0].title, 'Check the boil time of the kettle.');
  assert.equal(live().title, 'Check the boil time of the kettle.');
});

test('only the message that woke the thread counts, and only when you wrote it', () => {
  const context = '<message from="human" id="cmsg_1">An earlier one</message>';
  assert.equal(projectMessage(HUMAN, wake('The new one', { before: context })).text, 'The new one');
  assert.deepEqual(projectMessage(HUMAN, wake('From another agent', { from: 'claude' })), {
    mine: false,
    text: '',
    brief: null,
  });
  // Anything else is left to be read as it always was, a relay you pasted yourself too.
  assert.equal(projectMessage(HUMAN, 'Wake the kettle <wake>'), null);
  assert.equal(projectMessage(HUMAN, relay('Pasted')), null);
});

test('a live fork leaves out the copy of the conversation it came from, keeping its title', async (t) => {
  const parent = { sessionId: 'dddddddd-0000-4000-8000-000000000009' };
  const { live } = await read(t, [
    { type: 'custom-title', customTitle: 'Boil time', ...parent },
    { ...user(0, 'Check the boil time', HUMAN), ...parent },
    { ...reply(20, 'Three minutes.'), ...parent },
    { type: 'cost-state', totalCostUSD: 5, ...parent },
    user(60, 'And the lid?', HUMAN),
    reply(90, 'It is 12 cm.'),
  ]);
  const v = live();
  assert.deepEqual([v.turns, v.title, v.tokens.total, Math.round(v.cost * 100)], [1, 'Boil time', 6000, 3]);
});
