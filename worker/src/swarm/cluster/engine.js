// What makes a worker part of a cluster: it sends jobs, keeps their ledgers in step with the other
// members, hands out pieces when the calculation says it is the coordinator, and fetches the results of
// its own jobs. Everything goes through the other workers' ordinary HTTP API with the token each gave
// when this PC was accepted; a PC is only ever asked for what its owner offers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../../jobs/checkpoint.js';
import { newId } from '../../ids.js';
import { inside, WORKER_PORT } from '../common.js';
import { call as callNode, ensureBlob, loadNodes, removeNode, urlRefusal } from '../nodes.js';
import { discover, requestPair } from '../pair/hub.js';
import { expand } from '../tasks.js';
import { MAC_RE, wake } from '../wol.js';
import { active, clean, coordinator, finished, itemId, merge, paused } from './ledger.js';

const HEALTH_MS = 5000;
const SILENT_MS = 30_000; // a member not heard from for this long is gone
const LOST_MS = 10 * 60_000; // a result nobody can give for this long is made again
const KEEP_MS = 7 * 24 * 3600_000;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
/** A piece that is one part of a Blender frame, not a whole one. */
const isPart = (p) => p.type === 'blender-render' && p.args?.part !== undefined;
// parts of a frame by seed (RadeonProRender): any PC with the step renders one, and they are added up here
const isSeed = (p) => p.type === 'aihub-render' && p.args?.seed !== undefined;

export class Cluster {
  /**
   * dir: the worker's state folder; uid: this PC's lasting name in ledgers; self: { url, token() } of
   * this worker; cache: its blob cache; resultsDir: where results made or copied here stay.
   */
  constructor({ dir, uid, name, alwaysOn = false, self, cache, resultsDir, sessions = null, join = null, canSplit = () => false, env = process.env, log = () => {}, now = Date.now, call = callNode, find = discover, pair = requestPair, tickMs = 2000, healthMs = HEALTH_MS, silentMs = SILENT_MS }) {
    Object.assign(this, { uid, name, alwaysOn, self, cache, resultsDir, sessions, join, canSplit, env, log, now, call, find, pair, healthMs, silentMs });
    this.dir = path.join(dir, 'cluster');
    fs.mkdirSync(this.dir, { recursive: true });
    this.jobs = new Map();
    for (const f of fs.readdirSync(this.dir).filter((x) => x.endsWith('.json') && x !== 'wake.json')) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        this.#keep({ ...clean(raw), local: raw.local ?? {} }, { write: false });
      } catch (e) {
        this.log(`job ${f} could not be read: ${e.message}`);
      }
    }
    this.wakeFile = path.join(this.dir, 'wake.json'); // node id -> the cards to wake it by
    this.seen = new Map(); // uid -> { node, health, at }
    this.heard = new Map(); // uid -> when it last sent us a ledger
    this.asked = 0;
    this.found = null;
    this.pairing = new Map(); // address -> { code, state, note }
    this.busy = null;
    this.stopped = false;
    this.timer = tickMs ? setInterval(() => this.tick(), tickMs) : null;
    this.timer?.unref();
  }

  close() {
    this.stopped = true;
    clearInterval(this.timer);
    return this.busy;
  }

  // ---- the ledgers on disk

  #keep(job, { write = true } = {}) {
    const had = this.jobs.get(job.id);
    // inputs stay in the cache while the job is alive
    if (!had && active(job)) for (const sha of this.#inputs(job)) this.cache.pin(sha);
    if (had && active(had) && !active(job)) for (const sha of this.#inputs(job)) this.cache.pin(sha, -1);
    this.jobs.set(job.id, job);
    if (write) writeAtomic(path.join(this.dir, `${job.id}.json`), job);
  }

  #save(job) {
    this.#keep(job);
  }

  #inputs(job) {
    return new Set(job.chunks.flatMap((c) => c.payload.inputs.map((i) => i.sha256)));
  }

  #wire({ local, ...job }) {
    return job;
  }

  member(job, uid) {
    return !!job?.members.some((m) => m.uid === uid);
  }

  /** A ledger another PC sends. A job this PC does not know is taken only from the one who submitted it. */
  receive(raw, from) {
    const theirs = clean(raw);
    // a sign of life: this PC may not have added that one, and then this is all it ever hears from it
    if (from !== this.uid) this.heard.set(from, this.now());
    const mine = this.jobs.get(theirs.id);
    if (!mine) {
      if (theirs.uid !== from) throw bad('a job comes first from the PC that submitted it', 403);
      if (!this.member(theirs, this.uid)) throw bad('this PC is not in that job', 403);
      // `direct`: its submitter brought it here, so its pieces may run here
      this.#save({ ...theirs, local: { direct: true } });
      this.log(`job "${theirs.title}" from ${theirs.members.find((m) => m.uid === from)?.name ?? from}`);
    } else {
      if (!this.member(mine, from)) throw bad('you are not in that job', 403);
      this.#save({ ...merge(mine, theirs), local: mine.local });
    }
    return this.#wire(this.jobs.get(theirs.id));
  }

  // ---- the PCs this one sends to

  nodes() {
    return loadNodes(this.env).nodes.filter((n) => n.enabled);
  }

  async #look({ fresh = false } = {}) {
    if (!fresh && this.now() - this.asked < this.healthMs) return;
    this.asked = this.now();
    await Promise.all(this.nodes().map(async (node) => {
      try {
        const health = await this.call(node, 'GET', '/health', { timeoutMs: 4000, headers: { 'x-aihub-uid': this.uid } });
        if (health.uid && health.uid !== this.uid) {
          this.seen.set(health.uid, { node, health, at: this.now() });
          this.#noteMacs(node.id, health.macs);
        }
      } catch {}
    }));
  }

  /** A PC that allows it says which cards wake it: kept, to use when it sleeps. */
  #macs() {
    try {
      return JSON.parse(fs.readFileSync(this.wakeFile, 'utf8'));
    } catch {
      return {};
    }
  }

  #noteMacs(id, macs) {
    const had = this.#macs();
    const now = (Array.isArray(macs) ? macs : []).filter((m) => typeof m === 'string' && MAC_RE.test(m)).slice(0, 4);
    if (String(had[id] ?? '') === String(now)) return;
    if (now.length) had[id] = now;
    else delete had[id];
    writeAtomic(this.wakeFile, had);
  }

  async wake(id) {
    const macs = this.#macs()[id];
    if (!macs) throw bad('that PC never allowed being woken', 404);
    return wake(macs);
  }

  /** The members that answer now or sent a ledger lately, this PC among them. */
  alive() {
    const late = ([, at]) => this.now() - at < this.silentMs;
    return new Set([this.uid, ...[...this.seen].map(([uid, s]) => [uid, s.at]).filter(late).map(([uid]) => uid), ...[...this.heard].filter(late).map(([uid]) => uid)]);
  }

  #nodeOf(uid) {
    if (uid === this.uid) return { id: 'this PC', url: this.self.url, token: this.self.token() };
    const s = this.seen.get(uid);
    return s && this.now() - s.at < this.silentMs ? s.node : null;
  }

  #ask(uid, method, p, o = {}) {
    const node = this.#nodeOf(uid);
    if (!node) return Promise.reject(bad('not reachable', 503));
    return this.call(node, method, p, { ...o, headers: { 'x-aihub-uid': this.uid, ...o.headers } });
  }

  // ---- submitting

  /**
   * task: as for `aihub swarm submit` (tasks.js); paths relative to base. The inputs are copied into the
   * cache here and sent to every member, so that another PC can carry on when this one is gone.
   */
  async submit(task, { base = process.cwd(), outRoot } = {}) {
    const t = expand(task, base);
    const blender = t.payloads.some(isPart);
    if (blender && !this.canSplit()) throw bad('a split frame is put together here: tick Blender renders on this PC');
    const split = blender || t.payloads.some(isSeed);
    await this.#look({ fresh: true }); // a job's members are fixed here: who was added a moment ago belongs too
    const hashes = new Map();
    for (const file of new Set(t.payloads.flatMap((p) => p.inputs.map((i) => i.file)))) hashes.set(file, await this.#store(file));
    const chunks = t.payloads.map(({ on, want, ...p }, i) => ({
      n: i + 1, payload: { ...p, inputs: p.inputs.map(({ file, ...x }) => ({ ...x, sha256: hashes.get(file), ...(p.kind === 'comfy' && { ext: path.extname(file).toLowerCase() || undefined }) })) },
      state: 'queued', epoch: 0, attempts: 0, avoid: [], run: null, by: null, at: 0, files: [], error: null,
    }));
    const session = this.sessions?.open;
    // in a session the job goes to who joined it
    const others = [...this.seen].filter(([uid, s]) => this.alive().has(uid) && (!session || s.health.session?.some((x) => x.id === session.id)));
    const id = newId('c');
    const job = clean({
      id, uid: this.uid, title: t.title, kind: t.kind, created: this.now(), need: t.need, maxAttempts: t.maxAttempts,
      members: [{ uid: this.uid, name: this.name, alwaysOn: this.alwaysOn }, ...others.map(([uid, s]) => ({ uid, name: s.health.id, alwaysOn: !!s.health.alwaysOn }))],
      reach: { [this.uid]: others.map(([uid]) => uid) }, chunks, ctl: {}, ...(session && { session: { id: session.id } }),
    });
    const out = path.resolve(outRoot ?? base, t.spec.out && task.out ? t.spec.out : `${t.title.replace(/[^\w.-]+/g, '_').slice(0, 60)}-${id.slice(-6)}`);
    this.#save({ ...job, local: { direct: true, out, got: {}, ...(split && { split: { scene: hashes.get(t.payloads[0].inputs[0].file) ?? [...hashes.values()][0] } }) } });
    await this.#share(this.jobs.get(id));
    this.log(`job "${job.title}": ${chunks.length} piece(s), ${job.members.length} PC(s)`);
    return { job: id, pieces: chunks.length, pcs: job.members.length, out };
  }

  async #store(file) {
    const h = crypto.createHash('sha256');
    for await (const c of fs.createReadStream(file)) h.update(c);
    const sha = h.digest('hex');
    if (!this.cache.has(sha)) await this.cache.put(sha, fs.createReadStream(file), fs.statSync(file).size);
    return sha;
  }

  /** Sends a job's ledger (and, from its submitter, the inputs) to the members and takes back what they know. */
  async #share(job) {
    const mine = job.uid === this.uid;
    for (const m of job.members) {
      if (m.uid === this.uid || !this.#nodeOf(m.uid)) continue;
      try {
        const theirs = await this.#ask(m.uid, 'POST', `/cluster/jobs/${job.id}`, { json: this.#wire(this.jobs.get(job.id)), timeoutMs: 20_000 });
        const now = this.jobs.get(job.id);
        this.#save({ ...merge(now, clean(theirs)), local: now.local });
        if (mine && active(job)) for (const sha of this.#inputs(job)) await ensureBlob(this.#nodeOf(m.uid), this.cache.file(sha), sha);
      } catch {}
    }
  }

  /** Pause, resume, cancel: only the PC that submitted the job. */
  async control(id, action) {
    const job = this.jobs.get(id);
    if (!job) throw bad('no such job', 404);
    if (job.uid !== this.uid) throw bad('only the PC that submitted a job controls it', 403);
    const key = { pause: 'pausedAt', resume: 'resumedAt', cancel: 'cancelledAt' }[action];
    if (!key) throw bad('pause, resume or cancel');
    // never earlier than what it replaces, whatever the clock says
    const at = Math.max(this.now(), job.ctl.pausedAt + 1, job.ctl.resumedAt + 1);
    this.#save({ ...job, ctl: { ...job.ctl, [key]: at } });
    await this.#look();
    await this.#share(this.jobs.get(id));
    if (action === 'cancel') await this.#abort(this.jobs.get(id));
    return this.view(this.jobs.get(id));
  }

  async #abort(job) {
    for (const c of job.chunks) if (c.state === 'queued' && c.run) await this.#ask(c.run.on, 'DELETE', `/items/${itemId(job, c)}`).catch(() => {});
  }

  // ---- the loop

  tick() {
    if (this.stopped) return this.busy;
    this.busy ??= this.#round().catch((e) => this.log(`cluster: ${e.message}`)).finally(() => (this.busy = null));
    return this.busy;
  }

  async #round() {
    await this.#look();
    await this.#invite();
    for (const id of [...this.jobs.keys()]) {
      if (this.stopped) return;
      const job = this.jobs.get(id);
      const ended = job.ctl.cancelledAt || job.ctl.collectedAt;
      if (ended) {
        if (this.now() - ended > KEEP_MS) this.#forget(job);
        else if (!job.local.told) {
          // once more, so that the others stop and tidy up
          await this.#share(job);
          if (job.ctl.cancelledAt) await this.#abort(job);
          this.#dropResults(job);
          this.#save({ ...this.jobs.get(id), local: { ...job.local, told: true } });
        }
        continue;
      }
      await this.#share(job);
      const now = this.jobs.get(id);
      const alive = this.alive();
      if (coordinator(now, alive) === this.uid) await this.#handOut(now);
      if (this.alwaysOn && now.uid !== this.uid) await this.#copy(this.jobs.get(id));
      if (now.uid === this.uid) await this.#collect(this.jobs.get(id));
    }
  }

  /** A job of a session that has ended here: no more pieces are given out. */
  #over(job) {
    if (!job.session) return false;
    const left = this.sessions?.timeLeft(job.session.id);
    return !(left > 0);
  }

  /** Every PC this one sends to hears of the open session, once; also one that was asleep when it began. */
  async #invite() {
    const s = this.sessions?.mine;
    if (!s) return;
    const leftMs = s.until - this.now();
    if (leftMs < -600_000) return;
    for (const [uid] of this.seen) {
      if (s.sent.includes(uid) || !this.#nodeOf(uid)) continue;
      try {
        await this.#ask(uid, 'POST', '/cluster/session', { json: { id: s.id, leftMs: Math.max(0, leftMs) }, timeoutMs: 10_000 });
        this.sessions.sent(uid);
      } catch {}
    }
  }

  #forget(job) {
    this.#dropResults(job);
    this.jobs.delete(job.id);
    fs.rmSync(path.join(this.dir, `${job.id}.json`), { force: true });
  }

  #dropResults(job) {
    fs.rmSync(path.join(this.resultsDir, job.id), { recursive: true, force: true });
  }

  #set(id, n, change) {
    const job = this.jobs.get(id);
    this.#save({ ...job, chunks: job.chunks.map((c) => (c.n === n ? { ...c, ...change } : c)) });
  }

  /** What a PC would be asked to run for a piece. */
  #body(job, c) {
    const p = c.payload;
    return p.kind === 'comfy' ? { id: itemId(job, c), job: job.id, kind: 'comfy', workflow: p.workflow, inputs: p.inputs } : { id: itemId(job, c), job: job.id, kind: 'step', type: p.type, args: p.args, inputs: p.inputs };
  }

  async #handOut(job) {
    const id = job.id;
    // first see how the pieces already given out are doing
    for (const c of job.chunks) if (c.state === 'queued' && c.run) await this.#follow(job, c);
    const now = this.jobs.get(id);
    if (paused(now) || this.#over(now)) return;
    const alive = this.alive();
    const taken = new Set(); // PCs given a piece, or full, in this round
    for (const c of now.chunks) {
      if (c.state !== 'queued' || c.run) continue;
      const able = now.members.map((m) => m.uid).filter((uid) => alive.has(uid) && this.#nodeOf(uid) && !c.avoid.includes(uid) && this.#can(uid, c, now));
      const pcs = able.filter((uid) => !taken.has(uid) && !this.#better(uid, able, id));
      if (!pcs.length) continue;
      // the least loaded first
      pcs.sort((a, b) => this.#load(a) - this.#load(b));
      for (const uid of pcs) {
        try {
          for (const i of c.payload.inputs) if (this.cache.has(i.sha256)) await ensureBlob(this.#nodeOf(uid), this.cache.file(i.sha256), i.sha256);
          await this.#ask(uid, 'POST', '/items', { json: this.#body(now, c), timeoutMs: 30_000 });
          this.#set(id, c.n, { run: { on: uid, at: this.now() }, error: null });
          taken.add(uid);
          break;
        } catch (e) {
          if (e.status === 409 && !e.body?.busy && !e.body?.missing) {
            // the item is there already: someone before us started it
            this.#set(id, c.n, { run: { on: uid, at: this.now() } });
            taken.add(uid);
            break;
          }
          if (e.body?.busy) {
            taken.add(uid);
            const place = e.body.position ? `, place ${e.body.position} in line` : '';
            this.#set(id, c.n, { error: `waiting for ${now.members.find((m) => m.uid === uid)?.name}${place}` });
          } else if (!e.network && e.status && e.status !== 503 && e.status !== 403) this.#failed(id, c.n, uid, e.message);
        }
      }
      if (taken.size >= now.members.length) break;
    }
  }

  /** Seconds a piece of this job takes on each PC, from those it finished. */
  #speeds(job) {
    const by = {};
    for (const c of job.chunks) {
      if (c.state !== 'done' || !c.took) continue;
      const s = (by[c.by] ??= { n: 0, ms: 0 });
      s.n++;
      s.ms += c.took;
    }
    return by;
  }

  /**
   * As Charm++ balances by measured load: a slow PC gets no piece that a fast one would finish sooner,
   * even counting the piece the fast one is still on. Unknown PCs are always tried.
   */
  #better(uid, able, id) {
    const job = this.jobs.get(id);
    const speeds = this.#speeds(job);
    const avg = (u) => (speeds[u] ? speeds[u].ms / speeds[u].n : null);
    const mine = avg(uid);
    if (mine === null) return false;
    const waiting = job.chunks.filter((c) => c.state === 'queued' && !c.run).length;
    return able.some((other) => {
      const theirs = avg(other);
      if (other === uid || theirs === null) return false;
      const on = job.chunks.find((c) => c.run?.on === other && c.state === 'queued');
      const busyFor = on ? Math.max(0, theirs - (this.now() - on.run.at)) : 0;
      // it takes all that is left before this PC would finish one piece
      return busyFor + theirs * waiting < mine;
    });
  }

  #load(uid) {
    const h = uid === this.uid ? null : this.seen.get(uid)?.health;
    return h ? (h.busy ?? 0) + (h.line ?? 0) : 0;
  }

  #can(uid, c, job) {
    if (uid === this.uid && isPart(c.payload) && !this.canSplit()) return false;
    if (uid === this.uid) return !job.session || this.sessions?.allows(job.session.id, c.payload.kind === 'step' ? c.payload.type : 'comfy'); // else its own answer says what it takes
    const h = this.seen.get(uid)?.health;
    if (!h || h.paused) return false;
    if (h.emergency && h.emergency.uid !== job.uid) return false;
    // the host knows who gave what; another coordinator asks, and the PC itself says no if it did not
    if (job.session && job.uid === this.uid && !h.session?.some((x) => x.id === job.session.id && x.give.includes(c.payload.kind === 'step' ? c.payload.type : 'comfy'))) return false;
    if (!job.need.every((t) => (h.tags ?? []).includes(t))) return false;
    if (isPart(c.payload) && !h.parts) return false;
    return c.payload.kind === 'step' ? (h.steps ?? []).includes(c.payload.type) : !!h.comfy?.up;
  }

  /** An attempt that ended badly. */
  #failed(id, n, uid, error, { counted = true } = {}) {
    const job = this.jobs.get(id);
    const c = job.chunks[n - 1];
    const attempts = c.attempts + (counted ? 1 : 0);
    this.#set(id, n, { run: null, attempts, avoid: counted ? [...new Set([...c.avoid, uid])] : c.avoid, error: String(error).slice(0, 300), ...(attempts >= job.maxAttempts && { state: 'failed' }) });
    // every member has failed it: try them again while attempts are left
    const after = this.jobs.get(id).chunks[n - 1];
    if (after.state === 'queued' && job.members.every((m) => after.avoid.includes(m.uid))) this.#set(id, n, { avoid: [] });
  }

  async #follow(job, c) {
    const uid = c.run.on;
    if (!this.alive().has(uid)) {
      // the PC is gone: someone else makes it
      this.#set(job.id, c.n, { run: null, error: `${job.members.find((m) => m.uid === uid)?.name ?? uid} went away` });
      return;
    }
    let st;
    try {
      st = await this.#ask(uid, 'GET', `/items/${itemId(job, c)}`, { timeoutMs: 10_000 });
    } catch (e) {
      if (e.status !== 404) return;
      // no such item: done long ago and tidied, or the worker restarted
      const kept = await this.#ask(uid, 'GET', `/cluster/jobs/${job.id}/files/${c.n}`).catch(() => null);
      if (kept?.files?.length) this.#set(job.id, c.n, { state: 'done', by: uid, at: this.now(), took: this.now() - c.run.at, files: kept.files, run: null, error: null });
      else this.#set(job.id, c.n, { run: null });
      return;
    }
    if (st.state === 'running') return;
    if (st.state === 'done') this.#set(job.id, c.n, { state: 'done', by: uid, at: this.now(), took: this.now() - c.run.at, files: st.outputs, run: null, error: null });
    else if (st.preempted) this.#failed(job.id, c.n, uid, st.error, { counted: false });
    else {
      this.#failed(job.id, c.n, uid, st.error);
      // the program ran and said no: it will say so everywhere
      if (!st.retryable) this.#set(job.id, c.n, { state: 'failed' });
    }
    await this.#ask(uid, 'DELETE', `/items/${itemId(job, c)}`).catch(() => {});
  }

  // ---- results

  /** Fetches one result file from whoever has it into `to`, checked. */
  async #fetch(job, c, f, to) {
    const holders = [c.by, ...job.members.filter((m) => m.alwaysOn).map((m) => m.uid)];
    for (const uid of new Set(holders)) {
      if (!this.#nodeOf(uid)) continue;
      try {
        const res = await this.#ask(uid, 'GET', `/cluster/jobs/${job.id}/files/${c.n}/${f.name.split('/').map(encodeURIComponent).join('/')}`, { raw: true, timeoutMs: Math.max(60_000, f.size / 512) });
        if (!res.ok) continue;
        const tmp = `${to}.part`;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        const h = crypto.createHash('sha256');
        const w = fs.createWriteStream(tmp);
        for await (const chunk of res.body) {
          h.update(chunk);
          if (!w.write(chunk)) await new Promise((r) => w.once('drain', r));
        }
        await new Promise((r, j) => w.end((e) => (e ? j(e) : r())));
        if (h.digest('hex') !== f.sha256) {
          fs.rmSync(tmp, { force: true });
          continue;
        }
        fs.renameSync(tmp, to);
        return true;
      } catch {}
    }
    return false;
  }

  /** An always-on member keeps a second copy of every result. */
  async #copy(job) {
    for (const c of job.chunks) {
      if (c.state !== 'done' || c.by === this.uid) continue;
      for (const f of c.files) {
        const to = inside(this.resultsDir, path.join(job.id, String(c.n), f.name));
        if (to && !fs.existsSync(to)) await this.#fetch(job, c, f, to);
      }
    }
  }

  async #collect(job) {
    const got = { ...job.local.got };
    const missing = { ...job.local.missing };
    for (const c of job.chunks) {
      if (c.state !== 'done' || got[c.n] === c.epoch) continue;
      let all = true;
      for (const f of c.files) {
        const to = inside(job.local.out, `${String(c.n).padStart(4, '0')}_${f.name.replaceAll('/', '_')}`);
        if (to && !fs.existsSync(to)) all = (await this.#fetch(job, c, f, to)) && all;
      }
      if (all) {
        got[c.n] = c.epoch;
        delete missing[c.n];
      } else missing[c.n] ??= this.now();
    }
    let now = this.jobs.get(job.id);
    now = { ...now, local: { ...now.local, got, missing } };
    if (now.local.split) await this.#join(now);
    // nobody can give a result for a long time: that piece is made again, in a new round
    const lost = Object.entries(missing).filter(([, since]) => this.now() - since > LOST_MS).map(([n]) => Number(n));
    if (lost.length) {
      now.chunks = now.chunks.map((c) => (lost.includes(c.n) ? { ...c, epoch: c.epoch + 1, state: 'queued', run: null, by: null, files: [], at: 0, attempts: 0, avoid: [] } : c));
      for (const n of lost) delete now.local.missing[n];
      this.log(`job "${job.title}": ${lost.length} result(s) could not be fetched, making them again`);
    }
    if ((finished(now) || (this.#over(now) && !now.chunks.some((c) => c.run))) && now.chunks.every((c) => c.state !== 'done' || got[c.n] === c.epoch)) {
      now = { ...now, ctl: { ...now.ctl, collectedAt: this.now() } };
      this.log(`job "${job.title}" finished: ${now.chunks.filter((c) => c.state === 'done').length} of ${now.chunks.length}, results in ${now.local.out}`);
    }
    this.#save(now);
  }

  /**
   * A split frame: joined again whenever another part has arrived, so that the picture can be watched
   * as it gets cleaner. The last join is the result.
   */
  async #join(job) {
    const have = job.chunks.filter((c) => job.local.got[c.n] === c.epoch);
    const done = job.local.split.done ?? 0;
    if (!have.length || have.length === done) return;
    const files = have.flatMap((c) => c.files.map((f) => path.join(job.local.out, `${String(c.n).padStart(4, '0')}_${f.name.replaceAll('/', '_')}`))).filter((f) => f.endsWith('.exr') || f.endsWith('.rprpart'));
    try {
      await this.join(path.join(job.local.out, 'cadru.png'), files, job.local.split.scene);
      job.local = { ...job.local, split: { ...job.local.split, done: have.length, error: null } };
    } catch (e) {
      // tried again when the next part arrives
      job.local = { ...job.local, split: { ...job.local.split, done: have.length, error: e.message } };
      this.log(`job "${job.title}": ${e.message}`);
    }
  }

  /** The picture of a split frame as far as it has come, or null. */
  preview(id) {
    const file = this.jobs.get(id)?.local.out && path.join(this.jobs.get(id).local.out, 'cadru.png');
    return file && this.jobs.get(id).local.split && fs.existsSync(file) ? fs.readFileSync(file) : null;
  }

  // ---- what a page shows

  view(job) {
    const count = (s) => job.chunks.filter((c) => c.state === s).length;
    const who = coordinator(job, this.alive());
    const name = (uid) => job.members.find((m) => m.uid === uid)?.name ?? uid;
    const state = job.ctl.cancelledAt ? 'cancelled' : job.ctl.collectedAt ? (count('failed') ? 'ended with errors' : count('queued') ? 'session over' : 'done') : paused(job) ? 'paused' : job.chunks.some((c) => c.run) ? 'running' : 'waiting';
    return {
      id: job.id, title: job.title, mine: job.uid === this.uid, from: name(job.uid), state, done: count('done'), failed: count('failed'), total: job.chunks.length,
      coordinator: active(job) ? name(who) : null, on: [...new Set(job.chunks.filter((c) => c.run).map((c) => name(c.run.on)))],
      note: job.chunks.find((c) => c.error)?.error ?? null, out: job.local.out ?? null, session: job.session?.id ?? null,
      split: job.local.split ? { joined: job.local.split.done ?? 0, error: job.local.split.error ?? null } : null,
      made: Object.entries(this.#speeds(job)).map(([u, s]) => ({ name: name(u), pieces: s.n, seconds: Math.round(s.ms / 1000) })),
    };
  }

  list() {
    return [...this.jobs.values()].sort((a, b) => b.created - a.created).map((j) => this.view(j));
  }

  peers() {
    return this.nodes().map((n) => {
      const [uid, s] = [...this.seen].find(([, x]) => x.node.id === n.id) ?? [null, null];
      const up = !!s && this.now() - s.at < this.silentMs;
      const h = up ? s.health : null;
      return { id: n.id, uid, up, canWake: !up && !!this.#macs()[n.id], session: h?.session ?? [], paused: !!h?.paused, emergency: h?.emergency ?? null, busy: h?.busy ?? 0, line: h?.line ?? 0, offers: h?.steps ?? [], version: h?.version ?? null };
    });
  }

  // ---- adding and removing PCs

  async search() {
    const r = await this.find(this.env);
    this.found = r.found.filter((w) => !w.added && w.pairing);
    return { found: this.found, asked: r.asked };
  }

  async add(ip, { port } = {}) {
    const why = urlRefusal(`http://${ip}:${port ?? WORKER_PORT}`);
    if (why) throw bad(why);
    const r = await this.pair(this.env, { ip, port, name: this.name });
    const entry = { code: r.code, worker: r.worker, state: 'waiting', note: null };
    this.pairing.set(ip, entry);
    r.done.then(
      (id) => Object.assign(entry, { state: 'added', note: id }) && (this.asked = 0),
      (e) => Object.assign(entry, { state: 'failed', note: e.message }),
    );
    return { code: r.code, worker: r.worker };
  }

  remove(id) {
    for (const [uid, s] of this.seen) if (s.node.id === id) this.seen.delete(uid);
    return { removed: removeNode(this.env, id) };
  }

  /** Stops what runs on another PC of the cluster and goes first there, for one hour. */
  emergency(uid, reason) {
    return this.#ask(uid, 'POST', '/emergency', { json: { reason }, timeoutMs: 15_000 });
  }

  lift(uid) {
    return this.#ask(uid, 'DELETE', '/emergency', { timeoutMs: 15_000 });
  }
}
