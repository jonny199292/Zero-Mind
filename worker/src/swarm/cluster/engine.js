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
import { active, clean, coordinator, finished, itemId, merge, paused } from './ledger.js';

const HEALTH_MS = 5000;
const SILENT_MS = 30_000; // a member not heard from for this long is gone
const LOST_MS = 10 * 60_000; // a result nobody can give for this long is made again
const KEEP_MS = 7 * 24 * 3600_000;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

export class Cluster {
  /**
   * dir: the worker's state folder; uid: this PC's lasting name in ledgers; self: { url, token() } of
   * this worker; cache: its blob cache; resultsDir: where results made or copied here stay.
   */
  constructor({ dir, uid, name, alwaysOn = false, self, cache, resultsDir, env = process.env, log = () => {}, now = Date.now, call = callNode, find = discover, pair = requestPair, tickMs = 2000, healthMs = HEALTH_MS, silentMs = SILENT_MS }) {
    Object.assign(this, { uid, name, alwaysOn, self, cache, resultsDir, env, log, now, call, find, pair, healthMs, silentMs });
    this.dir = path.join(dir, 'cluster');
    fs.mkdirSync(this.dir, { recursive: true });
    this.jobs = new Map();
    for (const f of fs.readdirSync(this.dir).filter((x) => x.endsWith('.json'))) {
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        this.#keep({ ...clean(raw), local: raw.local ?? {} }, { write: false });
      } catch (e) {
        this.log(`job ${f} could not be read: ${e.message}`);
      }
    }
    this.seen = new Map(); // uid -> { node, health, at }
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

  async #look() {
    if (this.now() - this.asked < this.healthMs) return;
    this.asked = this.now();
    await Promise.all(this.nodes().map(async (node) => {
      try {
        const health = await this.call(node, 'GET', '/health', { timeoutMs: 4000, headers: { 'x-aihub-uid': this.uid } });
        if (health.uid && health.uid !== this.uid) this.seen.set(health.uid, { node, health, at: this.now() });
      } catch {}
    }));
  }

  /** The members that answer now, this PC among them. */
  alive() {
    return new Set([this.uid, ...[...this.seen].filter(([, s]) => this.now() - s.at < this.silentMs).map(([uid]) => uid)]);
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
    await this.#look();
    const hashes = new Map();
    for (const file of new Set(t.payloads.flatMap((p) => p.inputs.map((i) => i.file)))) hashes.set(file, await this.#store(file));
    const chunks = t.payloads.map(({ on, want, ...p }, i) => ({
      n: i + 1, payload: { ...p, inputs: p.inputs.map(({ file, ...x }) => ({ ...x, sha256: hashes.get(file), ...(p.kind === 'comfy' && { ext: path.extname(file).toLowerCase() || undefined }) })) },
      state: 'queued', epoch: 0, attempts: 0, avoid: [], run: null, by: null, at: 0, files: [], error: null,
    }));
    const others = [...this.seen].filter(([uid]) => this.alive().has(uid));
    const id = newId('c');
    const job = clean({
      id, uid: this.uid, title: t.title, kind: t.kind, created: this.now(), need: t.need, maxAttempts: t.maxAttempts,
      members: [{ uid: this.uid, name: this.name, alwaysOn: this.alwaysOn }, ...others.map(([uid, s]) => ({ uid, name: s.health.id, alwaysOn: !!s.health.alwaysOn }))],
      reach: { [this.uid]: others.map(([uid]) => uid) }, chunks, ctl: {},
    });
    const out = path.resolve(outRoot ?? base, t.spec.out && task.out ? t.spec.out : `${t.title.replace(/[^\w.-]+/g, '_').slice(0, 60)}-${id.slice(-6)}`);
    this.#save({ ...job, local: { direct: true, out, got: {} } });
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
    if (paused(now)) return;
    const alive = this.alive();
    const taken = new Set(); // PCs given a piece, or full, in this round
    for (const c of now.chunks) {
      if (c.state !== 'queued' || c.run) continue;
      const pcs = now.members.map((m) => m.uid).filter((uid) => alive.has(uid) && this.#nodeOf(uid) && !taken.has(uid) && !c.avoid.includes(uid) && this.#can(uid, c, now));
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

  #load(uid) {
    const h = uid === this.uid ? null : this.seen.get(uid)?.health;
    return h ? (h.busy ?? 0) + (h.line ?? 0) : 0;
  }

  #can(uid, c, job) {
    if (uid === this.uid) return true; // its own answer says what it takes
    const h = this.seen.get(uid)?.health;
    if (!h || h.paused) return false;
    if (h.emergency && h.emergency.uid !== job.uid) return false;
    if (!job.need.every((t) => (h.tags ?? []).includes(t))) return false;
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
      if (kept?.files?.length) this.#set(job.id, c.n, { state: 'done', by: uid, at: this.now(), files: kept.files, run: null, error: null });
      else this.#set(job.id, c.n, { run: null });
      return;
    }
    if (st.state === 'running') return;
    if (st.state === 'done') this.#set(job.id, c.n, { state: 'done', by: uid, at: this.now(), files: st.outputs, run: null, error: null });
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
    // nobody can give a result for a long time: that piece is made again, in a new round
    const lost = Object.entries(missing).filter(([, since]) => this.now() - since > LOST_MS).map(([n]) => Number(n));
    if (lost.length) {
      now.chunks = now.chunks.map((c) => (lost.includes(c.n) ? { ...c, epoch: c.epoch + 1, state: 'queued', run: null, by: null, files: [], at: 0, attempts: 0, avoid: [] } : c));
      for (const n of lost) delete now.local.missing[n];
      this.log(`job "${job.title}": ${lost.length} result(s) could not be fetched, making them again`);
    }
    if (finished(now) && now.chunks.every((c) => c.state !== 'done' || got[c.n] === c.epoch)) {
      now = { ...now, ctl: { ...now.ctl, collectedAt: this.now() } };
      this.log(`job "${job.title}" finished: ${now.chunks.filter((c) => c.state === 'done').length} of ${now.chunks.length}, results in ${now.local.out}`);
    }
    this.#save(now);
  }

  // ---- what a page shows

  view(job) {
    const count = (s) => job.chunks.filter((c) => c.state === s).length;
    const who = coordinator(job, this.alive());
    const name = (uid) => job.members.find((m) => m.uid === uid)?.name ?? uid;
    const state = job.ctl.cancelledAt ? 'cancelled' : job.ctl.collectedAt ? (count('failed') ? 'ended with errors' : 'done') : paused(job) ? 'paused' : job.chunks.some((c) => c.run) ? 'running' : 'waiting';
    return {
      id: job.id, title: job.title, mine: job.uid === this.uid, from: name(job.uid), state, done: count('done'), failed: count('failed'), total: job.chunks.length,
      coordinator: active(job) ? name(who) : null, on: [...new Set(job.chunks.filter((c) => c.run).map((c) => name(c.run.on)))],
      note: job.chunks.find((c) => c.error)?.error ?? null, out: job.local.out ?? null,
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
      return { id: n.id, uid, up, paused: !!h?.paused, emergency: h?.emergency ?? null, busy: h?.busy ?? 0, line: h?.line ?? 0, offers: h?.steps ?? [], version: h?.version ?? null };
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
