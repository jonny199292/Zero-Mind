// The swarm worker: runs on each PC, listening only on its Tailscale address (or 127.0.0.1 for a local worker).
// It runs two kinds of item: a ComfyUI workflow (through ComfyUI on 127.0.0.1) and a step type defined in its
// own worker.json. It never runs anything else. Every request needs the worker's token.
//   GET  /hello                  anyone on the tailnet: that a worker is here (no token)
//   POST /pair/request, GET /pair/status   asking to be paired (no token; the owner accepts, src/swarm/pair)
//   GET  /log                    what the log says about the caller
//   POST /token                  the next access token (the current one works until the new one is first used)
//   GET  /health                   state, slots, GPU, ComfyUI, step types; lend: the GPU it lends (docs/gpu.md)
//                                  rpc: its GPU for llama.cpp RPC (docs/llm-rpc.md)
//   GET  /comfy/object_info        ComfyUI's node classes and model files (cached)
//   HEAD /blobs/<sha256>           200 cached, 404 not
//   PUT  /blobs/<sha256>           store a file; refused when its hash differs
//   POST /items                    start an item (202), 409 when full or paused
//   GET  /items/<id>               its state, error, outputs
//   GET  /files/<id>/<name>        one output file
//   DELETE /items/<id>             stop it if running, delete its folder and the files ComfyUI wrote for it
//   GET  /check/down?mb=n, PUT /check/up   the link check: n MB of data, or a body counted and dropped
//   POST /pause {now?}, POST /resume
//   POST /cluster/jobs/<job>                 a job's ledger, both ways (src/swarm/cluster)
//   GET  /cluster/jobs/<job>/files/<n>[/<name>]   the results of a piece kept here
//   POST /emergency {reason}, DELETE /emergency   stop what runs and go first, for an hour
//   POST /cluster/session {id, leftMs}       an invitation to a timed session (the owner here answers)
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../adapters/run.js';
import { borrowEnv } from '../../gpu/borrow.js';
import { writeAtomic } from '../../jobs/checkpoint.js';
import { exposedNotice, otherFirewall } from '../../gpu/firewall.js';
import { Lender, LUPINE_PORT, RELAY_PORT } from '../../gpu/lender.js';
import { installed } from '../../gpu/lupine.js';
import { dedicatedCards } from '../../llm/borrow.js';
import { installed as llama, probeRpc } from '../../llm/install.js';
import { RPC_PORT, RPC_RELAY_PORT } from '../../llm/pins.js';
import { dataDir as magnitudeDir, DEFAULT_URL as MAGNITUDE_URL, summary as magnitudeSummary } from '../../magnitude/client.js';
import { VERSION } from '../../version.js';
import { workerLog } from '../pair/log.js';
import { PairError, Peers, PROTO } from '../pair/peers.js';
import { whois as tailscaleWhois } from '../pair/tailscale.js';
import { Cluster } from '../cluster/engine.js';
import { active, itemId } from '../cluster/ledger.js';
import { Line } from '../cluster/line.js';
import { Sessions } from '../cluster/session.js';
import { homeMacs } from '../wol.js';
import { usageSampler } from '../usage.js';
import { bearer, hashFile, HttpError, ID_RE, inside, isLocal, isPrivate, isTailnet, listFiles, NAME_RE, readJson, readToken, sameToken, sendJson, SHA_RE, tokenFrom, WORKER_PORT } from '../common.js';
import { BlobCache } from './cache.js';
import { Comfy } from './comfy.js';
import { APP, buildStep, stepProblems } from './steps.js';
import { upgradeSteps } from './offer.js';
import { joinParts as addParts } from './rpr/join.js';

const GB = 1024 ** 3;
const IDLE_FREE_MS = 5 * 60_000;
const KEEP_DONE_MS = 60 * 60_000; // a finished item nobody fetched is cleaned up after this

/** Reads and checks worker.json. Paths in it are relative to its folder. Returns { cfg, problems }. */
/** Deletes a file or folder; a file still locked (Windows) after a few tries is left for the next start, not thrown. */
function rmQuiet(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  } catch {}
}

export function loadWorkerConfig(file) {
  const dir = path.dirname(path.resolve(file));
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = [];
  const cfg = {
    id: raw.id, listen: raw.listen ?? '127.0.0.1', port: Number(raw.port ?? WORKER_PORT), slots: Math.max(1, Math.min(8, Number(raw.slots) || 1)),
    tokenFile: path.resolve(dir, raw.tokenFile ?? 'token'), workDir: path.resolve(dir, raw.workDir ?? 'work'), cacheMaxBytes: (Number(raw.cacheMaxGb) || 20) * GB,
    comfy: raw.comfy ?? null, steps: upgradeSteps(raw.steps ?? {}), tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
    gpu: null, gpuClient: raw.gpu?.client ? path.resolve(dir, raw.gpu.client) : null, rpc: null, magnitude: null,
    pairing: raw.pairing !== false, // "pairing": false takes no new requests
    lan: raw.lan === true, // "lan": true lets it listen on the home network, without encryption
    keepAwake: raw.keepAwake !== false, // "keepAwake": false lets the PC sleep while the worker runs
    alwaysOn: raw.alwaysOn === true, // "alwaysOn": true (a VPS): preferred to coordinate, keeps copies of results
  };
  // "magnitude": true reports this PC's Magnitude to the dispatcher's Magnitude page
  if (raw.magnitude) {
    cfg.magnitude = { url: raw.magnitude.url ?? MAGNITUDE_URL, dir: raw.magnitude.dir ? path.resolve(dir, raw.magnitude.dir) : magnitudeDir() };
    let host = null;
    try {
      host = new URL(cfg.magnitude.url).hostname;
    } catch {}
    if (!host || (!isLocal(host) && !isTailnet(host))) problems.push('magnitude.url must be on this PC (127.0.0.1) or its Tailscale address');
  }
  if (raw.llm?.rpc) {
    const exe = raw.llm.exe ? path.resolve(dir, raw.llm.exe) : llama().rpcServer;
    cfg.rpc = { exe, port: Number(raw.llm.port ?? RPC_RELAY_PORT), serverPort: Number(raw.llm.serverPort ?? RPC_PORT) };
    if (!exe || !fs.existsSync(exe)) problems.push('llm.rpc: no llama.cpp here: run `aihub llm install`, or set llm.exe');
  }
  if (raw.gpu?.lend) {
    const exe = raw.gpu.lupine ? path.resolve(dir, raw.gpu.lupine) : installed().serverExe;
    cfg.gpu = { lend: true, exe, port: Number(raw.gpu.port ?? RELAY_PORT), serverPort: Number(raw.gpu.serverPort ?? LUPINE_PORT), portBlocked: raw.gpu.portBlocked === true };
    if (!exe || !fs.existsSync(exe)) problems.push('gpu.lend: no Lupine server here: run `aihub gpu install --server`, or set gpu.lupine');
  }
  if (!ID_RE.test(String(cfg.id ?? ''))) problems.push('id: letters, digits, - and _ only');
  if (!isTailnet(cfg.listen) && !isLocal(cfg.listen) && !(cfg.lan && isPrivate(cfg.listen))) {
    problems.push(`listen must be this PC's Tailscale address (100.64.0.0/10) or 127.0.0.1 (a home network address only with "lan": true), not ${cfg.listen}`);
  }
  for (const [n, d] of Object.entries(cfg.steps)) problems.push(...stepProblems(n, d));
  return { cfg, problems };
}

const printed = (exe) => new Promise((resolve) => {
  try {
    execFile(exe, ['--help'], { windowsHide: true, timeout: 30_000 }, (e, out, err) => resolve(`${out}\n${err}`));
  } catch {
    resolve('');
  }
});

export async function startWorker({ cfg, sessionGraceMs = 5 * 60_000, log: print = () => {}, sampleGpu = null, usage = sampleGpu ? null : usageSampler({ dir: cfg.workDir }), whois = tailscaleWhois, now = Date.now, firewall = otherFirewall, awake = null, env = process.env, cluster: clusterOptions = {} }) {
  const token = tokenFrom(cfg.tokenFile);
  // peers, the log and the owner's local door live next to the token
  const stateDir = path.dirname(cfg.tokenFile);
  const journal = workerLog(stateDir, { now });
  const peers = new Peers({ dir: stateDir, log: journal, now });
  const log = (m) => (print(m), journal.add('note', m));
  fs.mkdirSync(path.join(cfg.workDir, 'items'), { recursive: true });
  const cache = new BlobCache(path.join(cfg.workDir, 'cache'), cfg.cacheMaxBytes);
  const comfy = cfg.comfy ? new Comfy(cfg.comfy) : null;
  const pauseFile = path.join(cfg.workDir, 'paused');
  const items = new Map(); // id -> { id, kind, state, error, retryable, outputs, ac, written, copied, ended }
  let lastComfy = 0;
  // who borrowed, from when to when, how many bytes: one line each in <workDir>/lends.jsonl, the last 20 kept at hand
  const lendsFile = path.join(cfg.workDir, 'lends.jsonl');
  // this PC's name in cluster ledgers: made once, stays with the folder
  const uidFile = path.join(stateDir, 'uid');
  if (!fs.existsSync(uidFile)) writeAtomic(uidFile, null, crypto.randomBytes(12).toString('hex'));
  const uid = fs.readFileSync(uidFile, 'utf8').trim();
  const resultsDir = path.join(cfg.workDir, 'results');
  const line = new Line({ now });
  const sessions = new Sessions({ dir: stateDir, now });
  const allowWake = path.join(stateDir, 'allow-wake'); // there when the owner lets accepted PCs wake this one
  let cluster = null;
  // an emergency stop asked by another PC (or this one): { uid, name, reason, until }
  const emergencyFile = path.join(stateDir, 'emergency.json');
  const noEmergency = path.join(stateDir, 'no-emergency');
  const emergency = () => {
    try {
      const e = JSON.parse(fs.readFileSync(emergencyFile, 'utf8'));
      return e.until > now() ? e : null;
    } catch {
      return null;
    }
  };
  let lends = [];
  try {
    lends = fs.readFileSync(lendsFile, 'utf8').split('\n').filter(Boolean).slice(-200).map((l) => JSON.parse(l));
    fs.writeFileSync(lendsFile, lends.map((l) => JSON.stringify(l) + '\n').join(''));
  } catch {}
  // a client reconnects often (llama.cpp opens many short connections): within a minute it is the same borrowing
  const noted = (kind) => (s) => {
    if (!s.in && !s.out) return; // a knock: someone checking that we answer
    const i = lends.findLastIndex((l) => l.kind === kind && l.from === s.from);
    if (i >= 0 && s.start - lends[i].end < 60_000) lends[i] = { ...lends[i], end: s.end, in: lends[i].in + s.in, out: lends[i].out + s.out };
    else lends.push({ kind, ...s });
    lends = lends.slice(-200);
    try {
      fs.writeFileSync(lendsFile, lends.map((l) => JSON.stringify(l) + '\n').join(''));
    } catch {}
  };
  // fail closed: a port without a login is not offered where we cannot tell that it is blocked
  const other = cfg.gpu?.lend && !cfg.gpu.portBlocked ? await firewall() : '';
  if (other) log(exposedNotice(other, cfg.gpu.serverPort));
  const lender = cfg.gpu?.lend && !other
    ? new Lender({ onSession: noted('lupine'), exe: cfg.gpu.exe, listen: cfg.listen, port: cfg.gpu.port, serverPort: cfg.gpu.serverPort, logFile: path.join(cfg.workDir, 'lupine.log'), log })
    : null;
  // only the dedicated cards are lent (--help loads the backends, which print what each card is)
  const lentCards = cfg.rpc ? dedicatedCards(await printed(cfg.rpc.exe)) : [];
  // llama.cpp's rpc-server has no password: it listens on loopback only, and the relay lets one PC in at a time
  const rpc = cfg.rpc
    ? new Lender({
      onSession: noted('rpc'), exe: cfg.rpc.exe, listen: cfg.listen, port: cfg.rpc.port, serverPort: cfg.rpc.serverPort, maxBorrowers: 1, probe: probeRpc, label: 'rpc', serverName: 'llama.cpp rpc-server',
      args: ['-H', '127.0.0.1', '-p', String(cfg.rpc.serverPort), '-c', ...(lentCards.length ? ['-d', lentCards.join(',')] : [])], env: { LLAMA_CACHE: path.join(cfg.workDir, 'rpc-cache') }, logFile: path.join(cfg.workDir, 'rpc.log'), log,
    })
    : null;
  const borrowSteps = Object.entries(cfg.steps).filter(([, d]) => d?.borrowGpu).map(([n]) => n);
  let freed = true;
  let wasPaused = fs.existsSync(pauseFile);

  // leftovers of a previous run: their dispatcher has re-queued them by now
  for (const d of fs.readdirSync(path.join(cfg.workDir, 'items'))) rmQuiet(path.join(cfg.workDir, 'items', d));

  const paused = () => fs.existsSync(pauseFile);
  const pausedNow = () => {
    try {
      return fs.readFileSync(pauseFile, 'utf8').startsWith('now');
    } catch {
      return false;
    }
  };
  const syncLender = () => Promise.all([lender, rpc].map((l) => l?.sync({ paused: paused(), now: pausedNow() }).catch((e) => log(`${l.label}: ${e.message}`))));
  const busy = () => [...items.values()].filter((i) => i.state === 'running').length;

  // while it can be asked for work the PC does not go to sleep; paused (or "keepAwake": false), it may
  const stayAwake = () => awake?.set(sessions.active || (cfg.keepAwake !== false && !paused()));
  stayAwake();

  /** Stops what a session still runs here: at once when the owner leaves it, after a grace when its time is up. */
  function overdue(grace = sessionGraceMs) {
    for (const it of items.values()) {
      if (it.state !== 'running' || !it.session) continue;
      const left = sessions.left(it.session);
      if (left !== null && left > -grace) continue;
      it.preempted = true;
      it.ac.abort();
      journal.add('session', `item ${it.id} stopped: the session is over`);
    }
  }

  // every few seconds: free ComfyUI's memory when paused or idle, and drop finished items nobody fetched
  const timer = setInterval(() => {
    const p = paused();
    if (comfy && !freed && ((p && !wasPaused) || (!busy() && Date.now() - lastComfy > IDLE_FREE_MS))) {
      freed = true;
      comfy.free().then((ok) => ok && log('ComfyUI memory freed'));
    }
    wasPaused = p;
    syncLender();
    stayAwake();
    overdue();
    for (const i of items.values()) if (i.ended && Date.now() - i.ended > KEEP_DONE_MS) remove(i.id);
  }, 2000);
  timer.unref();

  // the processor: how busy it was since the last time someone asked (no program is started)
  let cpuAt = null;
  const cpu = () => {
    const now = os.cpus().reduce((s, c) => {
      const total = Object.values(c.times).reduce((a, b) => a + b, 0);
      return { total: s.total + total, idle: s.idle + c.times.idle };
    }, { total: 0, idle: 0 });
    const d = cpuAt && { total: now.total - cpuAt.total, idle: now.idle - cpuAt.idle };
    cpuAt = now;
    return { cores: os.availableParallelism(), busyPct: d && d.total > 0 ? Math.round(100 * (1 - d.idle / d.total)) : null, memFreeMb: Math.round(os.freemem() / 1048576) };
  };
  // the graphics cards' names and memory: looked up once (that starts a program), refreshed when a page asks for stats
  let cards = [];
  const noteCards = (load) => {
    if (load?.length) cards = load.map((c) => ({ name: c.name, totalMb: c.totalMb, freeMb: c.totalMb !== null && c.usedMb !== null ? c.totalMb - c.usedMb : null }));
    return load;
  };
  const readCards = async (u) => (sampleGpu ? sampleGpu() : u?.gpus ?? []);
  Promise.resolve(usage?.()).then(readCards).then(noteCards).catch(() => {});

  // stats: the graphics card's load and the lending history, for the GPU page (a sample starts a program, so only on request)
  // the last lines of what the lent servers wrote, for the GPU page's Debug
  const tail = (name) => {
    try {
      const file = path.join(cfg.workDir, name);
      const fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 4096));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      fs.closeSync(fd);
      return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-30);
    } catch {
      return [];
    }
  };

  async function health({ stats = false, debug = false } = {}) {
    const c = comfy ? await comfy.stats() : null;
    const u = stats ? await usage?.() : null;
    let infoHash = null;
    if (c?.up) infoHash = await comfy.objectInfo().then((i) => i.hash).catch(() => null);
    return {
      id: cfg.id, version: VERSION, paused: paused(), busy: busy(), slots: cfg.slots, tags: cfg.tags,
      uid, alwaysOn: cfg.alwaysOn, emergency: emergency(), line: line.length,
      gpu: c?.gpu ?? null, vramFreeMb: c?.vramFreeMb ?? null, cpu: cpu(), cards, comfy: comfy ? { up: !!c?.up, objectInfoHash: infoHash } : null,
      steps: Object.keys(cfg.steps), parts: !!cfg.steps['blender-render']?.partArgs, cacheBytes: cache.bytes(),
      ...(borrowSteps.length ? { borrowSteps } : {}),
      ...(lender ? { lend: { ...(await lender.health()), serverPort: cfg.gpu.serverPort } } : {}),
      ...(rpc ? { rpc: await rpc.health() } : {}),
      ...(debug ? { logs: { ...(rpc ? { rpc: tail('rpc.log') } : {}), ...(lender ? { lupine: tail('lupine.log') } : {}) } } : {}),
      ...(stats ? { load: noteCards(await readCards(u)), ...(u?.cpu ? { usage: u } : {}), lends: lends.slice(-20), ...(cfg.magnitude ? { magnitude: await magnitudeSummary(cfg.magnitude) } : {}) } : {}),
    };
  }

  function itemDir(id) {
    return path.join(cfg.workDir, 'items', id);
  }

  /** Checks an item, places its inputs, and starts it. Problems the dispatcher should know at once throw here. */
  function start(body, me) {
    const { id } = body ?? {};
    if (!ID_RE.test(String(id ?? ''))) throw new HttpError(400, 'bad item id');
    if (items.has(id)) throw new HttpError(409, 'this item is already here');
    // a piece of a cluster job runs as this PC's own copy of the ledger says, not as the asker says
    let piece = null;
    if (body.job !== undefined) {
      const job = cluster.jobs.get(String(body.job));
      if (!job?.local.direct || !cluster.member(job, me.uid) || !active(job)) throw new HttpError(403, 'this PC has no such job from its submitter');
      const c = job.chunks.find((x) => itemId(job, x) === id);
      if (!c || c.state !== 'queued') throw new HttpError(400, 'no such piece to make');
      if (job.session && !sessions.allows(job.session.id, c.payload.kind === 'step' ? c.payload.type : 'comfy')) throw new HttpError(403, 'this PC is not in that session, or does not give that in it');
      piece = { job: job.id, n: c.n, uid: job.uid, session: job.session?.id };
      body = { id, kind: c.payload.kind, type: c.payload.type, args: c.payload.args, workflow: c.payload.workflow, inputs: c.payload.inputs };
    }
    const { kind } = body;
    const requester = piece?.uid ?? me.uid;
    if (paused()) throw new HttpError(409, 'paused', { busy: true });
    const e = emergency();
    // the owner's own hub is not held up; everything else waits for the emergency to pass
    if (e && requester !== e.uid && !(me.legacy && !piece)) throw new HttpError(409, `stopped for an emergency of ${e.name}`, { busy: true });
    const turn = line.take(piece?.job ?? me.id, cfg.slots - busy(), { local: piece ? piece.uid === uid : !!me.legacy });
    if (turn !== true) throw new HttpError(409, 'all slots are busy', { busy: true, position: turn });
    const inputs = Array.isArray(body.inputs) ? body.inputs : [];
    for (const i of inputs) {
      if (!SHA_RE.test(String(i?.sha256 ?? ''))) throw new HttpError(400, 'an input has no valid sha256');
      if (!cache.has(i.sha256)) throw new HttpError(409, `input ${i.sha256.slice(0, 12)} is not in the cache: upload it first`, { missing: i.sha256 });
    }
    const dir = itemDir(id);
    const inDir = path.join(dir, 'in');
    const outDir = path.join(dir, 'out');
    let run;
    if (kind === 'step') {
      const names = new Map();
      for (const i of inputs) {
        if (!NAME_RE.test(String(i.as ?? ''))) throw new HttpError(400, `bad input name ${i.as}`);
        names.set(i.as, path.join(inDir, i.as));
      }
      const spec = buildStep(cfg.steps, body.type, body.args ?? {}, names, outDir); // throws when not allowed
      // a step that borrows a GPU gets the lender the dispatcher picked, and only a Tailscale one
      let env;
      if (cfg.steps[body.type].borrowGpu) {
        const servers = Array.isArray(body.gpu?.servers) ? body.gpu.servers : [];
        const ok = (a) => {
          const m = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(String(a));
          return !!m && Number(m[2]) <= 65535 && (isTailnet(m[1]) || (cfg.lan && isPrivate(m[1])) || (isLocal(cfg.listen) && isLocal(m[1])));
        };
        if (!servers.length || !servers.every(ok)) throw new HttpError(409, 'no GPU to borrow', { busy: true });
        env = borrowEnv(servers, { clientDir: cfg.gpuClient ?? installed().clientDir }).env;
      }
      run = async (it) => {
        const r = await runProcess({ cmd: spec.cmd, args: spec.args, cwd: dir, env, timeoutMs: spec.timeoutMs, signal: it.ac.signal, outputFile: path.join(dir, 'log.txt') });
        it.tail = r.tail;
        if (r.spawnError) throw new HttpError(500, `cannot start ${body.type}: ${r.spawnError}`, { retryable: true });
        if (r.aborted) throw new HttpError(499, 'stopped', { retryable: true });
        if (r.timedOut) throw new HttpError(504, `${body.type} took longer than its timeout`, { retryable: true });
        if (r.exit !== 0) throw new HttpError(500, `${body.type} exited with ${r.exit}${r.errors[0] ? `: ${r.errors[0]}` : ''}`);
        return listFiles(outDir);
      };
    } else if (kind === 'comfy') {
      if (!comfy) throw new HttpError(400, 'this worker has no ComfyUI', { retryable: true });
      for (const i of inputs) if (i.ext !== undefined && !/^\.[\w]{1,8}$/.test(i.ext)) throw new HttpError(400, `bad input extension ${i.ext}`);
      run = async (it) => {
        lastComfy = Date.now();
        freed = false;
        const r = await comfy.run({ id, workflow: body.workflow, inputs: inputs.map((i) => ({ ...i, file: cache.file(i.sha256) })), outDir, signal: it.ac.signal });
        it.written = r.written;
        it.copied = r.copied;
        lastComfy = Date.now();
        return r.outputs;
      };
    } else throw new HttpError(400, 'kind must be step or comfy');

    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    if (kind === 'step') for (const i of inputs) placeInput(cache.file(i.sha256), path.join(inDir, i.as));
    const it = { id, kind, owner: me.id, piece, requester, session: piece?.session, state: 'running', started: Date.now(), ac: new AbortController(), outputs: [], written: [], copied: [], shas: inputs.map((i) => i.sha256) };
    for (const s of it.shas) cache.pin(s);
    items.set(id, it);
    const what = `item ${id} (${kind}${kind === 'step' ? ` ${body.type}` : ''})`;
    const by = { peer: me.id, login: me.login };
    print(`${what} started`);
    journal.add('item', `${what} started`, by);
    run(it)
      .then(async (names) => {
        it.outputs = await Promise.all(names.map(async (n) => {
          const f = path.join(outDir, n);
          return { name: n, size: fs.statSync(f).size, sha256: await hashFile(f) };
        }));
        // results of a cluster job stay here until its submitter has them
        if (piece) {
          const to = pieceDir(piece.job, piece.n);
          rmQuiet(to);
          fs.mkdirSync(path.dirname(to), { recursive: true });
          await moveDir(outDir, to);
        }
        it.state = 'done';
      })
      .catch((e) => {
        it.state = 'failed';
        it.error = e.message;
        it.retryable = !!e.retryable;
      })
      .finally(() => {
        it.ended = Date.now();
        for (const s of it.shas) cache.pin(s, -1);
        const done = `item ${id} ${it.state}${it.error ? `: ${it.error}` : ''}`;
        print(done);
        journal.add('item', `${done} after ${Math.round((it.ended - it.started) / 1000)}s`, by);
      });
    return { accepted: true };
  }

  const pieceDir = (job, n) => path.join(resultsDir, job, String(n));

  // Windows refuses to rename a folder while anything still holds a file in it (a scanner reading what
  // was just written): wait a moment, then copy instead.
  async function moveDir(from, to) {
    for (let i = 0; i < 10; i++) {
      try {
        return fs.renameSync(from, to);
      } catch (e) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    fs.cpSync(from, to, { recursive: true });
    rmQuiet(from);
  }

  function placeInput(from, to) {
    try {
      fs.linkSync(from, to); // same disk: no copy
    } catch {
      fs.copyFileSync(from, to);
    }
  }

  function remove(id) {
    const it = items.get(id);
    if (!it) return false;
    it.ac.abort();
    items.delete(id);
    const out = comfy?.outputDir;
    const inp = comfy?.inputDir;
    for (const f of it.written ?? []) if (out && inside(out, path.relative(out, f))) rmQuiet(f);
    for (const f of it.copied ?? []) if (inp && inside(inp, path.relative(inp, f))) rmQuiet(f);
    rmQuiet(itemDir(id));
    return true;
  }

  const view = (it) => ({ preempted: !!it.preempted, id: it.id, kind: it.kind, state: it.state, error: it.error ?? null, retryable: !!it.retryable, outputs: it.outputs, tail: it.tail?.slice(-2000) ?? null, ms: (it.ended ?? Date.now()) - it.started });

  // The files are read on each request, so a changed token counts at once. A token sent with POST /token waits in
  // <tokenFile>.next: its first use makes it the token and retires the old one.
  const nextFile = `${cfg.tokenFile}.next`;
  const HUB = { id: 'hub', legacy: true }; // whoever holds this PC's own token
  const authorised = (given) => {
    const current = readToken(cfg.tokenFile);
    if (current && sameToken(given, current)) return HUB;
    const next = readToken(nextFile);
    if (next && sameToken(given, next)) {
      fs.renameSync(nextFile, cfg.tokenFile);
      log('the access token was changed');
      return HUB;
    }
    return peers.who(given);
  };
  // a paired PC sees and stops only what it started itself
  const itemOf = (id, me) => {
    const it = items.get(id);
    if (!it) return null;
    // a member of the job may take over from whoever started the piece
    return me.legacy || it.owner === me.id || (it.piece && cluster.member(cluster.jobs.get(it.piece.job), me.uid)) ? it : null;
  };
  const addressOf = (req) => String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const pausedBy = () => {
    try {
      return /by:(\S+)/.exec(fs.readFileSync(pauseFile, 'utf8'))?.[1] ?? 'owner';
    } catch {
      return null;
    }
  };
  function setPause(on, { now: cut = false, me } = {}) {
    if (on) {
      // the owner's own pause stays the owner's
      if (!(me && !me.legacy && pausedBy() === 'owner')) fs.writeFileSync(pauseFile, `${cut ? 'now ' : ''}${new Date().toISOString()}${me && !me.legacy ? ` by:${me.id}` : ''}`);
    } else {
      if (me && !me.legacy && pausedBy() && pausedBy() !== me.id) throw new HttpError(409, 'this PC was paused by someone else: only its owner lifts it');
      fs.rmSync(pauseFile, { force: true });
    }
    journal.add(on ? 'pause' : 'resume', on ? (cut ? 'paused now' : 'paused') : 'resumed', { peer: me?.id, login: me?.login });
  }

  /** Stops what others run here and puts the asker first. */
  function setEmergency(me, reason) {
    const why = String(reason ?? '').trim().slice(0, 200);
    if (!why) throw new HttpError(400, 'an emergency needs its reason');
    if (!me.legacy && fs.existsSync(noEmergency)) throw new HttpError(403, 'the owner of this PC takes no emergency stops');
    const had = emergency();
    if (had && had.uid !== me.uid && !me.legacy) throw new HttpError(409, `already stopped for ${had.name}`);
    const e = { uid: me.uid, name: me.name ?? cfg.id, reason: why, until: now() + 3600_000 };
    fs.writeFileSync(emergencyFile, JSON.stringify(e));
    for (const it of items.values()) {
      if (it.state !== 'running' || it.requester === me.uid) continue;
      it.preempted = true;
      it.ac.abort();
    }
    journal.add('emergency', why, { peer: me.id, login: me.login });
    log(`emergency stop by ${e.name}: ${why}`);
    return e;
  }

  function liftEmergency(me) {
    const e = emergency();
    if (e && !me.legacy && e.uid !== me.uid) throw new HttpError(403, 'only who asked, or the owner, lifts it');
    fs.rmSync(emergencyFile, { force: true });
    if (e) journal.add('emergency', 'lifted', { peer: me.id, login: me.login });
    return { lifted: true };
  }

  /** The results of a piece kept here: the list, or one file. */
  async function results(req, res, me, parts) {
    const [, , job, , n, ...rest] = parts;
    if (!ID_RE.test(job) || !/^\d{1,5}$/.test(n ?? '')) throw new HttpError(400, 'bad piece');
    if (!me.legacy && !cluster.member(cluster.jobs.get(job), me.uid)) throw new HttpError(403, 'you are not in that job');
    const dir = pieceDir(job, n);
    if (!rest.length) return sendJson(res, 200, { files: await Promise.all(listFiles(dir).map(async (name) => ({ name, size: fs.statSync(path.join(dir, name)).size, sha256: await hashFile(path.join(dir, name)) }))) });
    const f = inside(dir, rest.join('/'));
    if (!f || !fs.existsSync(f) || !fs.statSync(f).isFile()) throw new HttpError(404, 'no such result');
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(f).size });
    return fs.createReadStream(f).pipe(res);
  }

  /** What anyone on the tailnet may ask: that there is a worker here, and to be paired with it. */
  async function open(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/hello') return sendJson(res, 200, { aihub: 'worker', proto: PROTO, id: cfg.id, version: VERSION, pairing: cfg.pairing }), true;
    if (req.method === 'POST' && url.pathname === '/pair/request') {
      if (!cfg.pairing) throw new HttpError(403, 'this PC takes no pairing requests');
      const ip = addressOf(req);
      // who is asking is what Tailscale says, never what the request says
      // a worker that listens only on this PC (tests, one machine) has no account to ask about
      const who = (await whois(ip)) ?? (isLocal(cfg.listen) && isLocal(ip) ? { login: 'this PC', device: os.hostname() } : null);
      if (!who) throw new HttpError(403, 'cannot tell who is asking: only Tailscale devices may pair');
      const out = peers.request(await readJson(req, 4096), { who, ip });
      print(`pairing request from ${who.login}, code ${out.code}: aihub-worker accept ${out.id}`);
      return sendJson(res, 202, out), true;
    }
    if (req.method === 'GET' && url.pathname === '/pair/status') return sendJson(res, 200, peers.status(url.searchParams.get('id'), req.headers['x-aihub-pair'])), true;
    return false;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://worker');
      if (await open(req, res, url)) return;
      const who = authorised(bearer(req));
      if (!who) throw new HttpError(401, 'token required');
      const me = { ...who, uid: who.legacy ? uid : peers.bind(who.id, req.headers['x-aihub-uid']) };
      const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
      const m = req.method;
      if (m === 'GET' && url.pathname === '/health') {
        const h = await health({ stats: url.searchParams.has('stats'), debug: me.legacy && url.searchParams.has('debug') });
        // the answer to an invitation, and how to wake this PC: for accepted PCs that said who they are
        if (me.uid && !me.legacy) {
          h.session = sessions.answersFor(me.uid);
          if (fs.existsSync(allowWake)) h.macs = homeMacs();
        }
        // who else borrowed is not a paired PC's business
        if (!me.legacy && h.lends) h.lends = h.lends.filter((l) => String(l.from).replace(/^::ffff:/, '') === addressOf(req));
        return sendJson(res, 200, h);
      }
      if (m === 'GET' && url.pathname === '/log') return sendJson(res, 200, { lines: journal.read({ peer: me.id }) });
      if (m === 'POST' && url.pathname === '/token') {
        const { token: fresh } = await readJson(req);
        if (!/^[0-9a-f]{64}$/.test(String(fresh ?? ''))) throw new HttpError(400, 'a token is 64 hex characters');
        if (me.legacy) writeAtomic(nextFile, null, fresh + '\n');
        else peers.next(me.id, fresh);
        return sendJson(res, 200, { ok: true });
      }
      if (m === 'GET' && url.pathname === '/comfy/object_info') {
        if (!comfy) throw new HttpError(404, 'no ComfyUI on this worker');
        const i = await comfy.objectInfo().catch((e) => {
          throw new HttpError(503, `ComfyUI is not answering: ${e.message}`);
        });
        return sendJson(res, 200, { hash: i.hash, info: i.data });
      }
      if (parts[0] === 'blobs' && parts.length === 2) {
        if (m === 'HEAD') {
          res.writeHead(cache.has(parts[1]) ? 200 : 404);
          return res.end();
        }
        if (m === 'PUT') return sendJson(res, 200, { stored: await cache.put(parts[1], req, Number(req.headers['content-length'])) });
      }
      if (parts[0] === 'cluster' && parts[1] === 'jobs') {
        if (!me.uid) throw new HttpError(403, 'this PC does not know which one you are');
        if (m === 'POST' && parts.length === 3) {
          const body = await readJson(req);
          if (body.id !== parts[2]) throw new HttpError(400, 'the job id does not match');
          // this PC's own engine asks too: it already has the ledger
          return sendJson(res, 200, cluster.receive(body, me.uid));
        }
        if (m === 'GET' && parts[3] === 'files' && parts.length >= 5) return await results(req, res, me, parts);
      }
      if (m === 'POST' && url.pathname === '/cluster/session') {
        if (!me.uid || me.legacy) throw new HttpError(403, 'only an accepted PC invites');
        const body = await readJson(req, 4096);
        const known = sessions.invites.some((x) => x.id === body.id);
        const out = sessions.invite(body, { uid: me.uid, name: me.name });
        if (!known) journal.add('session', `${me.name} asks this PC into a session of ${Math.round(body.leftMs / 60000)} min`, { peer: me.id, login: me.login });
        overdue();
        return sendJson(res, 200, out);
      }
      if (url.pathname === '/emergency' && (m === 'POST' || m === 'DELETE')) {
        if (!me.uid) throw new HttpError(403, 'this PC does not know which one you are');
        return sendJson(res, 200, m === 'POST' ? setEmergency(me, (await readJson(req, 4096)).reason) : liftEmergency(me));
      }
      if (m === 'POST' && url.pathname === '/items') return sendJson(res, 202, start(await readJson(req), me));
      if (parts[0] === 'items' && parts.length === 2) {
        const it = itemOf(parts[1], me);
        if (m === 'GET') return it ? sendJson(res, 200, view(it)) : sendJson(res, 404, { error: 'no such item' });
        if (m === 'DELETE') return sendJson(res, 200, { removed: it ? remove(parts[1]) : false });
      }
      if (m === 'GET' && parts[0] === 'files' && parts.length >= 3) {
        const it = itemOf(parts[1], me);
        const name = parts.slice(2).join('/');
        if (!it || !it.outputs.some((o) => o.name === name)) throw new HttpError(404, 'no such output');
        const f = inside(path.join(itemDir(it.id), 'out'), name);
        if (!f) throw new HttpError(400, 'bad name');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(f).size });
        return fs.createReadStream(f).pipe(res);
      }
      if (m === 'GET' && url.pathname === '/check/down') {
        const mb = Math.max(1, Math.min(256, Number(url.searchParams.get('mb')) || 8));
        const chunk = crypto.randomBytes(1024 * 1024);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': mb * chunk.length });
        for (let i = 0; i < mb; i++) if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
        return res.end();
      }
      if (m === 'PUT' && url.pathname === '/check/up') {
        let n = 0;
        for await (const c of req) {
          n += c.length;
          if (n > 256 * 1024 * 1024) throw new HttpError(413, 'too much');
        }
        return sendJson(res, 200, { bytes: n });
      }
      if (m === 'POST' && (url.pathname === '/pause' || url.pathname === '/resume')) {
        if (url.pathname === '/pause') setPause(true, { now: (await readJson(req)).now, me });
        else setPause(false, { me });
        await syncLender();
        return sendJson(res, 200, { paused: paused() });
      }
      throw new HttpError(404, `no route ${m} ${url.pathname}`);
    } catch (e) {
      if (!res.headersSent) sendJson(res, e.status ?? 500, { error: e.message, retryable: !!e.retryable, busy: !!e.busy, ...(e.missing ? { missing: e.missing } : {}) });
      else res.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.listen, () => (server.off('error', reject), resolve()));
  });
  const port = server.address().port;
  await syncLender();

  /** Puts the parts of a frame together with this PC's own Blender (blender/join.py). */
  async function joinParts(out, files, sceneSha) {
    if (files.every((f) => f.endsWith('.rprpart'))) return addParts(out, files);
    const def = cfg.steps['blender-render'];
    if (!def) throw new Error('joining the parts needs Blender ticked on this PC');
    const dir = fs.mkdtempSync(path.join(cfg.workDir, 'join-'));
    try {
      const scene = path.join(dir, 'scene.blend');
      placeInput(cache.file(sceneSha), scene);
      const tmp = path.join(dir, 'joined.png');
      const r = await runProcess({ cmd: def.cmd, args: ['-b', '--factory-startup', '--disable-autoexec', scene, '--python-exit-code', '1', '-P', path.join(APP, 'src/swarm/worker/blender/join.py'), '--', tmp, ...files], cwd: dir, timeoutMs: 10 * 60_000 });
      if (r.exit !== 0 || !fs.existsSync(tmp)) throw new Error(`the parts could not be joined${r.errors?.[0] ? `: ${r.errors[0]}` : ''}`);
      fs.copyFileSync(tmp, out);
    } finally {
      rmQuiet(dir);
    }
  }

  /** An MP4 from the frames of a finished job, made here with Blender (blender/video.py). */
  async function makeVideo(id, fps) {
    const def = cfg.steps['blender-render'];
    if (!def) throw new HttpError(409, 'a video is made with Blender: tick Blender renders on this PC');
    const out = cluster.jobs.get(id)?.local.out;
    if (!out || !fs.existsSync(out)) throw new HttpError(404, 'no results of that job here');
    const frames = fs.readdirSync(out).filter((f) => /_frame_\d+\.(png|jpg|jpeg|exr|tif|tiff)$/i.test(f)).sort((a, b) => Number(/_frame_(\d+)\./.exec(a)[1]) - Number(/_frame_(\d+)\./.exec(b)[1])).map((f) => path.join(out, f));
    if (frames.length < 2) throw new HttpError(409, 'a video needs at least two frames');
    const video = path.join(out, 'video.mp4');
    const r = await runProcess({ cmd: def.cmd, args: ['-b', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '-P', path.join(APP, 'src/swarm/worker/blender/video.py'), '--', video, String(Math.max(1, Math.min(120, Math.trunc(fps)))), ...frames], cwd: out, timeoutMs: 30 * 60_000 });
    if (r.exit !== 0 || !fs.existsSync(video)) throw new HttpError(500, `the video could not be made${r.errors?.[0] ? `: ${r.errors[0]}` : ''}`);
    return { video, frames: frames.length };
  }

  cluster = new Cluster({
    dir: stateDir, uid, sessions, join: (out, files, sceneSha) => joinParts(out, files, sceneSha), canSplit: () => !!cfg.steps['blender-render']?.partArgs, name: cfg.id, alwaysOn: cfg.alwaysOn, self: { url: `http://${cfg.listen}:${port}`, token: () => readToken(cfg.tokenFile) }, cache, resultsDir, env, log, now, ...clusterOptions,
  });
  const OWNER = { id: 'owner', legacy: true, uid, name: cfg.id };

  /** What this PC can give to a session. */
  const offered = () => [...Object.keys(cfg.steps), ...(comfy ? ['comfy'] : [])];
  const note = (text) => (journal.add('session', text), stayAwake());
  const sessionView = () => ({
    mine: sessions.open && { id: sessions.open.id, until: sessions.open.until, joined: cluster.peers().filter((p) => p.session.some((x) => x.id === sessions.open.id)).map((p) => ({ name: p.id, give: p.session.find((x) => x.id === sessions.open.id).give })) },
    invites: sessions.invites.filter((x) => x.until > now() && x.state !== 'refused'),
    offered: offered(), allowWake: fs.existsSync(allowWake),
  });

  // What only the owner of this PC may do: used by the door below and by the local page (page.js)
  const owner = async (method, pathname, body = {}) => {
    const routes = {
      'GET /state': () => ({ id: cfg.id, version: VERSION, listen: cfg.listen, port, paused: paused(), busy: busy(), pairing: cfg.pairing }),
      'GET /requests': () => ({ requests: peers.waiting() }),
      'POST /accept': () => peers.accept(body.id),
      'POST /refuse': () => peers.refuse(body.id),
      'GET /peers': () => ({ peers: peers.list() }),
      'GET /usage': async () => ({ usage: (await usage?.()) ?? null }),
      'GET /cluster': () => ({ session: sessionView(), uid, peers: cluster.peers(), jobs: cluster.list(), found: cluster.found, pairing: Object.fromEntries(cluster.pairing), emergency: emergency(), emergencies: !fs.existsSync(noEmergency) }),
      'POST /cluster/find': () => cluster.search(),
      'POST /cluster/add': () => cluster.add(String(body.ip), { port: body.port }),
      'POST /cluster/remove': () => cluster.remove(String(body.id)),
      'POST /cluster/submit': () => cluster.submit(body.task, { base: body.base, outRoot: body.outRoot }),
      'POST /cluster/job': () => cluster.control(String(body.id), body.action),
      'POST /cluster/emergency': () => cluster.emergency(String(body.uid), body.reason),
      'POST /cluster/lift': () => cluster.lift(String(body.uid)),
      'GET /cluster/preview': () => ({ png: cluster.preview(String(body.id))?.toString('base64') ?? null }),
      'POST /cluster/video': () => makeVideo(String(body.id), Number(body.fps) || 24),
      'POST /session/start': async () => {
        const s = sessions.start(Math.round(Number(body.minutes) * 60_000));
        note(`session of ${body.minutes} min opened`);
        await cluster.tick();
        return s;
      },
      'POST /session/end': async () => {
        sessions.end();
        note('session ended by its owner');
        await cluster.tick();
        return { ended: true };
      },
      'POST /session/join': () => {
        const i = sessions.join(String(body.id), body.give ?? offered(), offered());
        note(`joined the session of ${i.name}, giving ${i.give.join(', ')}`);
        return i;
      },
      'POST /session/refuse': () => (sessions.refuse(String(body.id)), { refused: true }),
      'POST /session/leave': () => {
        const i = sessions.leave(String(body.id));
        overdue(0);
        note(`left the session of ${i.name}`);
        return { left: true };
      },
      'POST /wake': () => cluster.wake(String(body.id)),
      'POST /wake/allow': () => (body.on ? fs.writeFileSync(allowWake, '') : fs.rmSync(allowWake, { force: true }), { allowWake: !!body.on }),
      'POST /emergency': () => setEmergency(OWNER, body.reason),
      'POST /emergency/lift': () => liftEmergency(OWNER),
      'POST /emergency/allow': () => (body.on ? fs.rmSync(noEmergency, { force: true }) : fs.writeFileSync(noEmergency, ''), { emergencies: !!body.on }),
      'POST /revoke': () => peers.revoke(body.id),
      'GET /log': () => ({ lines: journal.read() }),
      'POST /pause': async () => (setPause(true, { now: body.now }), await syncLender(), { paused: true }),
      'POST /resume': async () => (setPause(false), await syncLender(), { paused: false }),
    };
    const route = routes[`${method} ${pathname}`];
    if (!route) throw new HttpError(404, 'no such route');
    return route();
  };

  // The owner's door: on this PC only, with a secret made at each start (<dir>/admin.json). This is where
  // pairing requests are accepted: no peer can reach it.
  const adminToken = crypto.randomBytes(32).toString('hex');
  const admin = http.createServer(async (req, res) => {
    try {
      if (!sameToken(bearer(req), adminToken)) throw new HttpError(401, 'token required');
      const { pathname } = new URL(req.url, 'http://admin');
      const body = req.method === 'POST' ? await readJson(req, 1024 * 1024) : {};
      sendJson(res, 200, await owner(req.method, pathname, body));
    } catch (e) {
      sendJson(res, e.status ?? 500, { error: e.message });
    }
  });
  await new Promise((resolve) => admin.listen(0, '127.0.0.1', resolve));
  const adminFile = path.join(stateDir, 'admin.json');
  fs.writeFileSync(adminFile, JSON.stringify({ port: admin.address().port, token: adminToken, pid: process.pid }), { mode: 0o600 });
  log(`aihub worker ${cfg.id} ${VERSION} on http://${cfg.listen}:${port} (${cfg.slots} slot${cfg.slots > 1 ? 's' : ''}; steps: ${Object.keys(cfg.steps).join(', ') || 'none'}; ComfyUI: ${comfy ? comfy.url : 'no'})`);
  return {
    port, url: `http://${cfg.listen}:${port}`, token,
    lender, rpc, peers, owner, cluster, uid,
    close: () => new Promise((r) => {
      clearInterval(timer);
      awake?.set(false);
      const lenders = [lender?.close(), rpc?.close(), cluster?.close()];
      for (const id of [...items.keys()]) remove(id);
      rmQuiet(adminFile);
      admin.closeAllConnections?.();
      admin.close();
      server.closeAllConnections?.();
      server.close(() => Promise.all(lenders).finally(r));
    }),
  };
}
