// Work that's written in more than one transcript, so it counts once. Claude Code
// starts a forked session (a fork, a side chat, a rewind) with a copy of the
// conversation so far, and a session that moves to another folder is written there
// again, each request, message and tool call keeping the id it had. The copy may
// say whose it was (its lines name the first session) or not, so what's shared is
// found by those ids. Codex and Pi say when a fork was made, and their readers
// leave out what came before it.
// @ts-check

/**
 * What a usage-index record has, as far as this goes. Requests and messages have
 * their id last; `foreign` has the ids its lines say are another session's, and
 * `born` is when its file was made.
 * @typedef {{ file: string, session: string, sub: boolean, project?: string | null, born?: number, lastT: number, foreign: Set<string>, events: any[], prompts: any[], calls: any[], edits: any[], compactions: any[] }} Rec
 */

const EVENT_ID = 6;
const PROMPT_ID = 4;
const EDIT_ID = 5;

const lastOf = (/** @type {Rec} */ f) => Math.max(f.lastT || 0, f.prompts[f.prompts.length - 1]?.[0] || 0);

/**
 * Which records are whose, and what each one only has a copy of.
 * `mainOf(session)` is a session's own transcript, the one it went on in when it
 * has moved folder. `own(record)` is the record without its copies: the same
 * record when it has none, else a stand-in for it with the rest of its fields.
 * @param {Iterable<any>} records
 */
export function sortCopies(records) {
  /** @type {Rec[]} */
  const all = [...records];
  /** @type {Map<string, number>} */
  const born = new Map(); // session → when its first transcript was made
  /** @type {Map<string, Rec>} */
  const mains = new Map();
  for (const f of all) {
    born.set(f.session, Math.min(born.get(f.session) ?? Infinity, f.born || Infinity));
    if (f.sub) continue;
    const m = mains.get(f.session);
    const later = m ? lastOf(f) - lastOf(m) || (f.born || 0) - (m.born || 0) : 1;
    if (later > 0) mains.set(f.session, f);
  }

  /** The record whose own `id` is comes first: the session it was made in, and there the transcript that went on. */
  const owner = (/** @type {string} */ id, /** @type {Rec} */ a, /** @type {Rec} */ b) => {
    const order =
      Number(a.foreign.has(id)) - Number(b.foreign.has(id)) ||
      (a.session === b.session
        ? lastOf(b) - lastOf(a) || (b.born || 0) - (a.born || 0)
        : (born.get(a.session) || 0) - (born.get(b.session) || 0) || (a.session < b.session ? -1 : 1)) ||
      (a.file < b.file ? -1 : 1);
    return order <= 0 ? a : b;
  };

  /** @type {Map<Rec, Set<string>>} */
  const copied = new Map();
  /** @type {(list: Iterable<Rec>, idsOf: (f: Rec) => Iterable<string | null | undefined>) => void} */
  const sort = (list, idsOf) => {
    /** @type {Map<string, Rec>} */
    const owners = new Map();
    for (const f of list)
      for (const id of idsOf(f)) {
        if (!id) continue;
        const before = owners.get(id);
        if (before === f) continue;
        if (!before) {
          owners.set(id, f);
          continue;
        }
        const first = owner(id, before, f);
        const copy = first === f ? before : f;
        owners.set(id, first);
        (copied.get(copy) || copied.set(copy, new Set()).get(copy))?.add(id);
      }
  };
  // Sharing starts with the conversation, so only transcripts that share some of it are looked at further.
  sort(all, function* (f) {
    for (const e of f.events) yield e[EVENT_ID];
    for (const p of f.prompts) yield p[PROMPT_ID];
  });
  const shared = new Set(copied.keys());
  if (shared.size) {
    const ids = new Set([...copied.values()].flatMap((s) => [...s]));
    const sharing = all.filter(
      (f) =>
        shared.has(f) || f.events.some((e) => ids.has(e[EVENT_ID])) || f.prompts.some((p) => ids.has(p[PROMPT_ID])),
    );
    sort(sharing, function* (f) {
      for (const c of f.calls) yield c.id;
      for (const c of f.compactions) yield c.id;
    });
  }

  /** @type {Map<Rec, any>} */
  const views = new Map();
  for (const [f, ids] of copied) {
    const mine = (/** @type {string} */ id) => !ids.has(id);
    views.set(
      f,
      Object.assign(Object.create(f), {
        events: f.events.filter((e) => mine(e[EVENT_ID])),
        prompts: f.prompts.filter((p) => mine(p[PROMPT_ID])),
        calls: f.calls.filter((c) => mine(c.id)),
        edits: f.edits.filter((e) => mine(e[EDIT_ID])),
        compactions: f.compactions.filter((c) => mine(c.id)),
      }),
    );
  }
  return {
    own: (/** @type {any} */ f) => views.get(f) || f,
    mainOf: (/** @type {string} */ session) => mains.get(session) || null,
    /** Every session that has a transcript of its own, with it. */
    mains,
    /** The requests that are copies, as the index keeps requests. */
    copies: () => [...copied].flatMap(([f, ids]) => f.events.filter((e) => ids.has(e[EVENT_ID]))),
  };
}
