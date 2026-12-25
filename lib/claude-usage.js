// Claude Code transcripts, read for the usage index: `applyClaudeLine` turns one
// line into the record's history (cost, messages, tool calls, edits, skills,
// compactions, plan-limit hits), and the helpers below are shared with the live
// view in claude.js.

import { projectName } from './agents.js';
import { cacheEffect, contextUsed, costParts, usageCost, usageTokens } from './pricing.js';
import { addEvent, cacheRebuild, lineCount, settleCall, startCall } from './readers.js';
import { failReason, shellInfo } from './tool-failures.js';
import { isSlight, notePrompt } from './titles.js';

const SKILL_DIR = 'Base directory for this skill: ';
// A tool call you turned down, as its result says.
export const REJECTED = /doesn't want to proceed|was rejected|user denied|permission to use .* was denied/i;

/** A tool result's text. */
export function resultText(block) {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => x?.text || '').join(' ');
  return '';
}

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&amp;': '&' };
const plain = (s) => s.replace(/&(?:lt|gt|quot|apos|amp|#39);/g, (e) => ENTITIES[e]).trim();

/**
 * What a line sent through a Claude project says; null for any other. A
 * project's thread on this Mac gets what you typed in the project wrapped as
 * <wake><project><message from="human">…</message></project></wake>, and what its
 * coordinator says as <relay from="coordinator">…<note>…</note></relay>. `mine` is
 * whether you wrote it, and `brief` the coordinator's note, which says what the
 * thread is for.
 * @returns {{ mine: boolean, text: string, brief: string | null } | null}
 */
export function projectMessage(ev, raw) {
  if (ev.origin?.kind !== 'human' && /^\s*<relay[\s>]/.test(raw)) {
    const note = /<note>([\s\S]*?)<\/note>/.exec(raw);
    return { mine: false, text: '', brief: note ? plain(note[1]) || null : null };
  }
  if (!/^\s*<wake[\s>]/.test(raw)) return null;
  const all = [...raw.matchAll(/<message\b([^>]*)>([\s\S]*?)<\/message>/g)];
  // The message that woke it; others are there for context, and came before.
  const woke = all.filter((m) => /\btrigger="true"/.test(m[1]));
  const mine = (woke.length ? woke : all).filter((m) => /\bfrom="human"/.test(m[1]));
  const text = mine
    .map((m) => plain(m[2]))
    .filter(Boolean)
    .join('\n');
  return { mine: !!text, text, brief: null };
}

/**
 * Keep a message of yours as what the session is called without a title. In a
 * project's thread, one too slight to go by ("okay") gives way to its coordinator's brief.
 */
export const nameBy = (x, text) => notePrompt(x, x.brief && isSlight(text) ? x.brief : text);

/**
 * The skills a Claude Code session was offered, from its skill_listing: their
 * names, and a line about each from the listing's text ("- name: what it does").
 */
function skillListing(a) {
  const names = Array.isArray(a.names) ? a.names.filter((n) => typeof n === 'string' && n.length <= 120) : [];
  const about = {};
  const byLength = [...names].sort((x, y) => y.length - x.length);
  for (const chunk of String(a.content || '').split(/\n(?=- )/)) {
    const line = chunk.replace(/^- /, '');
    const name = byLength.find((n) => line.startsWith(`${n}: `));
    if (name)
      about[name] = line
        .slice(name.length + 2)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
  }
  return { names, about };
}

const text = (v, n) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null);

/** What a tool call was about, to show with the message that set it off: the file it read or changed, the command it ran, the search. */
export function callSubject(name, input = {}) {
  const file = text(input.file_path, 400) || text(input.notebook_path, 400) || null;
  let what = null;
  if (name === 'Bash') what = text(input.command, 200);
  else if (name === 'Grep' || name === 'Glob') what = text(input.pattern, 100);
  else if (name === 'WebFetch') what = text(input.url, 200);
  else if (name === 'WebSearch') what = text(input.query, 120);
  else if (name === 'Task' || name === 'Agent') what = text(input.description, 120) || text(input.subagent_type, 60);
  else if (name === 'Skill') what = text(input.skill, 80);
  return { file, what };
}

/**
 * The lines a file-editing tool call adds and removes, as { path, added, removed },
 * with the file it names as `path` (or null); null for any other tool. Both the
 * live view and the history count them once the call went through.
 */
export function claudeEdit(name, input = {}) {
  const path = input.file_path || input.notebook_path || null;
  switch (name) {
    case 'Edit':
      return { path, added: lineCount(input.new_string), removed: lineCount(input.old_string) };
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      return {
        path,
        added: edits.reduce((n, e) => n + lineCount(e.new_string), 0),
        removed: edits.reduce((n, e) => n + lineCount(e.old_string), 0),
      };
    }
    case 'Write':
      return { path, added: lineCount(input.content), removed: 0 };
    case 'NotebookEdit':
      return { path, added: lineCount(input.new_source), removed: 0 };
  }
  return null;
}

// Lines worth parsing; the rest (tool results that went fine, bookkeeping) are skipped unread.
const interesting = (line) =>
  line.includes('"usage"') ||
  line.includes('quotaLimits') ||
  line.includes('"custom-title"') ||
  line.includes('"ai-title"') ||
  line.includes('compact_boundary') ||
  line.includes('"agent-name"') ||
  line.includes('"is_error":true') ||
  line.includes('"skill_listing"') ||
  (line.includes('"type":"user"') && !line.includes('"tool_result"'));

/**
 * How the tool calls in a user line ended: one that failed or you turned down, and
 * an edit waiting to hear whether it went through, which only then changes lines.
 */
function toolResults(f, content) {
  for (const b of Array.isArray(content) ? content : []) {
    if (b.type !== 'tool_result') continue;
    const call = f.callById.get(b.tool_use_id);
    if (!call) continue;
    const waiting = !!call.edits;
    let status = 'ok';
    let reason = null;
    if (b.is_error) {
      const result = resultText(b);
      if (REJECTED.test(result)) status = 'denied';
      else {
        // null when it didn't really fail (grep finding nothing).
        const why = failReason(call, result);
        if (why !== null) {
          status = 'error';
          reason = why || null;
        }
      }
    }
    if (status === 'ok' && !waiting) continue;
    if (waiting) f.editsWaiting--;
    settleCall(f, call, status, reason);
  }
}

/** One line of a Claude Code transcript, into the index record `f`; `addText` keeps a message's text for search. */
export function applyClaudeLine(f, line, addText) {
  if (!interesting(line)) {
    // A result that went fine is read only while an edit waits for one.
    if (f.editsWaiting > 0 && line.includes('"tool_result"')) {
      try {
        toolResults(f, JSON.parse(line).message?.content);
      } catch {}
    }
    return;
  }
  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    return;
  }
  // Claude Code files each session under the folder it was started in (its path with
  // every other character turned into '-'); that folder names the project.
  if (ev.cwd && !f.rooted) {
    if (ev.cwd.replace(/[^a-zA-Z0-9]/g, '-') === f.dirName) {
      f.project = projectName(ev.cwd);
      f.cwd = ev.cwd; // the folder the session was started in
      f.rooted = true;
    } else {
      f.project = projectName(ev.cwd);
      f.cwd ||= ev.cwd;
    }
  }
  // Its title: the one you gave it, else the one Claude Code wrote for it.
  if (ev.type === 'custom-title' || ev.type === 'ai-title') {
    if (ev.type === 'custom-title') f.customTitle = ev.customTitle || f.customTitle;
    else f.aiTitle = ev.aiTitle || f.aiTitle;
    f.title = f.customTitle || f.aiTitle;
    return;
  }
  // A fork starts with a copy of the conversation it came from, whose lines can still name that session.
  const foreign = ev.sessionId && ev.sessionId !== f.session;
  // Your messages, notices and compactions count once, however often they're written.
  if ((ev.type === 'user' || ev.type === 'system') && ev.uuid) {
    if (f.lineSeen.has(ev.uuid)) return;
    f.lineSeen.add(ev.uuid);
    if (foreign) f.foreign.add(ev.uuid);
  }
  if (ev.type === 'agent-name') {
    f.agentName = ev.agentName || f.agentName;
    return;
  }
  const t = ev.timestamp ? Date.parse(ev.timestamp) : null;
  // The skills this session was offered; a later listing only adds to the first.
  if (ev.type === 'attachment' && ev.attachment?.type === 'skill_listing') {
    const listed = skillListing(ev.attachment);
    if (ev.attachment.isInitial !== false || !f.skillList) f.skillList = { t, ...listed };
    else
      f.skillList = {
        t,
        names: [...new Set([...f.skillList.names, ...listed.names])],
        about: { ...f.skillList.about, ...listed.about },
      };
    return;
  }
  if (ev.type === 'user') {
    const c = ev.message?.content;
    const raw =
      typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join(' ')
          : '';
    // A skill you ran as a command (it's told apart from other commands later,
    // by the skills on offer), and where a skill that loaded lives.
    const command = raw.includes('<command-name>/') && raw.match(/<command-name>\/([^<\s]{1,120})<\/command-name>/);
    if (command && t) f.skills.push([t, command[1], 'you', `${t}:${command[1]}`, null]);
    if (raw.startsWith(SKILL_DIR)) {
      const dir = raw.slice(SKILL_DIR.length).split('\n')[0].trim();
      const last = f.skills[f.skills.length - 1];
      if (last && !last[4] && Math.abs(last[0] - t) < 60_000) last[4] = dir;
    }
    toolResults(f, c);
    const project = projectMessage(ev, raw);
    if (project?.brief) f.brief ||= project.brief.replace(/\s+/g, ' ').slice(0, 70);
    // A message starts a stretch of work: one from you, an interruption, or
    // something else like a background task finishing (or a subagent's task).
    if (!ev.isMeta && !ev.isCompactSummary) {
      const clean = (project ? project.text : raw.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      const interrupt = clean.startsWith('[Request interrupted');
      if ((clean || project) && t) {
        const origin = ev.origin?.kind;
        const kind = interrupt
          ? 'interrupt'
          : (project ? project.mine : origin === 'human' || (!origin && !ev.isVisibleInTranscriptOnly))
            ? 'human'
            : 'other';
        f.prompts.push([t, f, kind, kind === 'human' ? clean.slice(0, 90) : null, ev.uuid]);
        if (kind === 'human' && f.keepText && !f.sub) addText?.(f, t, 'you', clean, ev.uuid);
      }
      if (clean && !interrupt && (!project || project.mine)) nameBy(f, clean.slice(0, 70));
    }
  }
  if (!t) return;
  const q = ev.quotaLimits;
  if (q && q.status === 'rejected' && q.resetsAt && !f.hits.some((h) => h.t === t)) {
    f.hits.push({
      t,
      type: q.rateLimitType || 'five_hour',
      resetsAt: q.resetsAt > 1e10 ? q.resetsAt : q.resetsAt * 1000,
      // Neither extra usage nor another model to go on with: only a reset lets you work again.
      locked: q.overageStatus === 'rejected' && !q.unifiedRateLimitFallbackAvailable,
      rec: f,
    });
  }
  if (ev.type === 'system' && ev.subtype === 'compact_boundary') {
    const meta = ev.compactMetadata || {};
    f.compactions.push({ t, trigger: meta.trigger || 'auto', before: meta.preTokens || 0, rec: f, id: ev.uuid });
    return;
  }
  const m = ev.message;
  if (ev.type !== 'assistant' || !m || m.model === '<synthetic>') return;
  // Each content block is its own line, so edits are read from every line…
  for (const b of Array.isArray(m.content) ? m.content : []) {
    // A tool call counts once, by its id, and so do the lines its edit changed.
    if (b.type === 'tool_use' && b.id && !f.callById.has(b.id)) {
      if (foreign) f.foreign.add(b.id);
      const shell = b.name === 'Bash' ? shellInfo(b.input?.command) : {};
      const { file, what } = callSubject(b.name, b.input);
      // A call has gone through until its result says otherwise (results that went
      // fine aren't read), but an edit waits for its result to change any lines.
      const call = startCall(f, b.id, {
        t,
        name: b.name,
        program: shell.program || null,
        simple: !!shell.simple,
        status: 'ok',
        file,
        what,
      });
      // A skill the agent chose to use.
      if (b.name === 'Skill' && typeof b.input?.skill === 'string')
        f.skills.push([t, b.input.skill.replace(/^\//, '').slice(0, 120), 'agent', b.id, null]);
      const edit = claudeEdit(b.name, b.input);
      if (edit && (edit.added || edit.removed)) {
        call.edits = [{ path: file, added: edit.added, removed: edit.removed }];
        f.editsWaiting = (f.editsWaiting || 0) + 1;
      }
    }
    if (b.type === 'text' && f.keepText && !f.sub)
      addText?.(f, t, 'agent', b.text, `${m.id}:${String(b.text || '').slice(0, 40)}`);
  }
  // …but the usage they repeat is counted once per message.
  if (!m.usage) return;
  const key = m.id || ev.requestId;
  if (key) {
    if (f.seen.has(key)) return;
    f.seen.add(key);
    if (foreign) f.foreign.add(key);
  }
  const u = usageTokens(m.usage);
  const write = u.write5m + u.write1h;
  const tokens = u.input + u.output + u.cacheRead + write;
  const cost = usageCost(m.model, m.usage);
  const { saved, writeCost } = cacheEffect(m.model, m.usage);
  const rebuild = cacheRebuild(f, t, { write, read: u.cacheRead, fresh: u.input });
  const detail = {
    read: u.cacheRead,
    write,
    fresh: u.input,
    output: u.output,
    saved,
    writeCost,
    context: contextUsed(m.usage),
    rebuild,
    costKnown: cost != null,
    parts: costParts(m.model, m.usage),
  };
  if (tokens || cost) addEvent(f, t, cost, tokens, m.model, detail, key);
}
