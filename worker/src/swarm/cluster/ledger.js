// The small record of a cluster job that every member keeps: what the pieces are, who made which, and
// the sha256 and size of each result. Only this travels between PCs (a few KB), never the results.
//   job = { id, uid (who submitted), title, kind, created, need, maxAttempts,
//           members: [{ uid, name, alwaysOn }], reach: { uid: [uid] },
//           chunks: [{ n, payload, state: 'queued'|'done'|'failed', epoch, attempts, avoid, run, by, at, files, error }],
//           ctl: { pausedAt, resumedAt, cancelledAt, collectedAt } }   written by the submitter only
// `local` (what one PC knows for itself) is never sent. Two copies are joined by merge(), in any order.
import crypto from 'node:crypto';
import { ID_RE, NAME_RE, SHA_RE } from '../common.js';

export const MAX_CHUNKS = 10_000;
const bad = (m) => Object.assign(new Error(m), { status: 400 });
const times = ['pausedAt', 'resumedAt', 'cancelledAt', 'collectedAt'];

export const itemId = (job, c) => `${job.id}-${c.n}-${c.epoch}`;
export const paused = (job) => job.ctl.pausedAt > job.ctl.resumedAt;
export const active = (job) => !job.ctl.cancelledAt && !job.ctl.collectedAt;
export const finished = (job) => job.chunks.every((c) => c.state !== 'queued');

/** A file name of a result: it becomes a path on the PC that fetches it. */
export const safeName = (name) => typeof name === 'string' && name.length < 300 && name.split('/').every((p) => NAME_RE.test(p) || /^[\w][\w.\- #()]{0,99}$/.test(p));

function cleanFiles(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((f) => safeName(f?.name) && SHA_RE.test(String(f.sha256)) && Number.isInteger(f.size) && f.size >= 0).map(({ name, size, sha256 }) => ({ name, size, sha256 }));
}

/** A job as another PC sent it, with nothing in it that was not checked. */
export function clean(raw) {
  if (![raw?.id, raw?.uid].every((x) => typeof x === 'string' && ID_RE.test(x))) throw bad('not a job');
  if (!Array.isArray(raw.members) || !raw.members.length || raw.members.length > 64 || !raw.members.every((m) => typeof m?.uid === 'string' && ID_RE.test(m.uid))) throw bad('a job has members');
  if (!Array.isArray(raw.chunks) || !raw.chunks.length || raw.chunks.length > MAX_CHUNKS) throw bad(`a job has 1 to ${MAX_CHUNKS} pieces`);
  const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  return {
    id: raw.id, uid: raw.uid, title: String(raw.title ?? 'job').slice(0, 200), kind: raw.kind === 'comfy' ? 'comfy' : 'step', created: num(raw.created),
    need: Array.isArray(raw.need) ? raw.need.map(String).slice(0, 16) : [], maxAttempts: Math.max(1, Math.min(10, Number(raw.maxAttempts) || 3)),
    members: raw.members.map((m) => ({ uid: m.uid, name: String(m.name ?? m.uid).slice(0, 80), alwaysOn: !!m.alwaysOn })),
    reach: Object.fromEntries(Object.entries(raw.reach ?? {}).filter(([k, v]) => ID_RE.test(k) && Array.isArray(v)).map(([k, v]) => [k, v.filter((x) => ID_RE.test(String(x))).slice(0, 64)])),
    chunks: raw.chunks.map((c, i) => {
      const p = c?.payload;
      if (!p || (p.kind !== 'step' && p.kind !== 'comfy') || !Array.isArray(p.inputs) || !p.inputs.every((x) => SHA_RE.test(String(x?.sha256)))) throw bad('a piece without a usable payload');
      return {
        n: i + 1, payload: p, state: ['done', 'failed'].includes(c.state) ? c.state : 'queued', epoch: Math.trunc(num(c.epoch)), attempts: Math.trunc(num(c.attempts)),
        avoid: Array.isArray(c.avoid) ? c.avoid.filter((x) => ID_RE.test(String(x))).slice(0, 64) : [],
        run: typeof c.run?.on === 'string' && ID_RE.test(c.run.on) ? { on: c.run.on, at: num(c.run.at) } : null,
        by: typeof c.by === 'string' && ID_RE.test(c.by) ? c.by : null, at: num(c.at), took: num(c.took), files: cleanFiles(c.files), error: c.error ? String(c.error).slice(0, 300) : null,
      };
    }),
    ctl: Object.fromEntries(times.map((k) => [k, num(raw.ctl?.[k])])),
    // sent in a timed session: only the PCs that joined it make pieces, and only while it lasts
    ...(typeof raw.session?.id === 'string' && ID_RE.test(raw.session.id) && { session: { id: raw.session.id } }),
  };
}

/** One piece known by two PCs. A later round (epoch) replaces an earlier one; in a round, the first result stays. */
function mergeChunk(a, b) {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? a : b;
  const rank = { done: 2, failed: 1, queued: 0 };
  if (a.state !== b.state) return rank[a.state] > rank[b.state] ? a : b;
  if (a.state === 'done') return a.at < b.at || (a.at === b.at && String(a.by) <= String(b.by)) ? a : b;
  const run = !a.run ? b.run : !b.run ? a.run : a.run.at >= b.run.at ? a.run : b.run;
  // a later attempt knows more, its run included (none, when that attempt ended)
  const newer = a.attempts !== b.attempts ? (a.attempts > b.attempts ? a : b) : null;
  return { ...a, attempts: Math.max(a.attempts, b.attempts), avoid: [...new Set([...a.avoid, ...b.avoid])].sort(), run: newer ? newer.run : run, error: (newer ?? a).error ?? b.error };
}

/** `mine` with what `theirs` knows. The pieces, their payloads and the members stay as first written. */
export function merge(mine, theirs) {
  if (mine.id !== theirs.id || mine.uid !== theirs.uid || mine.chunks.length !== theirs.chunks.length) throw bad('not the same job');
  const reach = { ...mine.reach };
  for (const [uid, list] of Object.entries(theirs.reach)) reach[uid] = [...new Set([...(reach[uid] ?? []), ...list])].sort();
  return {
    ...mine, reach,
    chunks: mine.chunks.map((c, i) => ({ ...mergeChunk(c, theirs.chunks[i]), payload: c.payload })),
    ctl: Object.fromEntries(times.map((k) => [k, Math.max(mine.ctl[k], theirs.ctl[k])])),
  };
}

/**
 * Who hands out the pieces now, worked out the same way by everyone: among the members that answer,
 * first those that reach all the others, then the ones that are always on, then the highest
 * sha256(job + PC). No vote, no leader to lose.
 */
export function coordinator(job, alive) {
  const all = job.members.map((m) => m.uid);
  const score = (m) => {
    const reaches = all.every((u) => u === m.uid || job.reach[m.uid]?.includes(u));
    return `${reaches ? 1 : 0}${m.alwaysOn ? 1 : 0}${crypto.createHash('sha256').update(`${job.id}${m.uid}`).digest('hex')}`;
  };
  return job.members.filter((m) => alive.has(m.uid)).map((m) => [score(m), m.uid]).sort((a, b) => b[0].localeCompare(a[0]))[0]?.[1] ?? null;
}
