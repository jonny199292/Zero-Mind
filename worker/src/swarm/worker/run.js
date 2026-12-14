// `aihub-worker run`: the worker of the portable folder (Porneste.cmd). Everything stays in that
// folder. It starts the worker once Tailscale has an address, shows the owner's page in the browser,
// and ends with 75 when a newer version waits to be started.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../../jobs/checkpoint.js';
import { VERSION } from '../../version.js';
import { HttpError, isLocal, isTailnet, tailnetAddress, tokenFrom, WORKER_PORT } from '../common.js';
import { join, refusal } from '../pair/tailscale.js';
import { offers, setOffer } from './offer.js';
import { startPage } from './page.js';
import { REMOVE_CMD } from './remove.js';
import { loadWorkerConfig, startWorker } from './server.js';
import { autostart, startupDir } from './startup.js';
import * as update from './update.js';

export const RESTART = 75;
const DAY = 24 * 3600_000;

/** Writes a new worker.json and its token: nothing is offered until the owner says so. */
export function initConfig(file, { listen, workDir, id, port = WORKER_PORT }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const name = id ?? (process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'worker').toLowerCase().replace(/[^\w-]/g, '-');
  writeAtomic(file, {
    id: name, listen, port, tokenFile: 'token', slots: 1, workDir, cacheMaxGb: 20, tags: [],
    comfy: null,
    steps: {},
    _help: 'comfy: { "url": "http://127.0.0.1:8188", "inputDir": "<ComfyUI>/input", "outputDir": "<ComfyUI>/output" }. steps: see docs/swarm.md. Only what is listed here can run on this PC.',
  });
  tokenFrom(path.join(path.dirname(file), 'token'));
  return name;
}

export function openBrowser(url, { env = process.env, platform = process.platform, run = spawn } = {}) {
  if (env.AIHUB_NO_BROWSER) return;
  const child = platform === 'win32'
    ? run('cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' })
    : run('xdg-open', [url], { stdio: 'ignore', detached: true });
  child.on?.('error', () => {});
  child.unref?.();
}

/** The page of a copy that already runs from this folder, or null. */
async function running(pageFile) {
  try {
    const { port, token } = JSON.parse(fs.readFileSync(pageFile, 'utf8'));
    const r = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    return r.ok ? `http://127.0.0.1:${port}/#${token}` : null;
  } catch {
    return null;
  }
}

/**
 * root: the folder with Porneste.cmd; app: the folder of the running program. Returns a handle whose
 * `done` resolves to the exit code, or {done} at once when this folder already runs.
 */
export async function runPortable({ root, app, open = openBrowser, print = console.log, address = tailnetAddress, blocked = refusal, port, every = 5000, awake = null, startup = startupDir() }) {
  const data = path.join(root, 'data');
  const file = path.join(data, 'worker.json');
  const pageFile = path.join(data, 'page.json');
  const autoFile = path.join(data, 'auto-update');
  fs.mkdirSync(data, { recursive: true });
  const atSignIn = startup ? autostart(startup, root) : null;
  // a folder unpacked before this existed, then updated, gets the "remove all" script too
  const remover = path.join(root, 'Sterge-tot.cmd');
  if (fs.existsSync(path.join(root, 'Porneste.cmd')) && (!fs.existsSync(remover) || fs.readFileSync(remover, 'utf8') !== REMOVE_CMD)) fs.writeFileSync(remover, REMOVE_CMD);

  const already = await running(pageFile);
  if (already) {
    print('Ruleaza deja: deschid pagina.');
    open(already);
    return { done: Promise.resolve(0) };
  }

  let worker = null;
  let trouble = null;
  let working = null;
  let noTailscale = false;
  let offered = null;
  let checkedAt = 0;
  let ended = false;
  let finish;
  const done = new Promise((r) => (finish = r));
  const unconfirmed = () => fs.existsSync(path.join(data, 'unconfirmed'));
  const confirm = () => update.confirm({ root, data, app });

  // one change to the worker at a time
  let queue = Promise.resolve();
  const serial = (fn) => (queue = queue.then(fn, fn));

  async function start() {
    if (worker || ended) return;
    const ip = address();
    let cfg = fs.existsSync(file) ? loadWorkerConfig(file) : null;
    const local = cfg && isLocal(cfg.cfg.listen);
    noTailscale = !ip && !local;
    if (noTailscale) {
      trouble = 'Tailscale nu e conectat. Pornesc singur când e gata.';
      return confirm(); // not the program's fault
    }
    const why = !local && (await blocked());
    if (why) {
      trouble = `Tailscale e folosit de alt utilizator Windows, asa ca worker-ul nu poate afla cine cere. (${why})`;
      return confirm();
    }
    if (!cfg) initConfig(file, { listen: ip, workDir: path.join(root, 'work'), ...(port !== undefined && { port }) });
    else if (!local && isTailnet(cfg.cfg.listen) && cfg.cfg.listen !== ip) {
      // another account or a new address: listen where this PC is now
      writeAtomic(file, { ...JSON.parse(fs.readFileSync(file, 'utf8')), listen: ip });
    }
    cfg = loadWorkerConfig(file);
    if (cfg.problems.length) throw new Error(cfg.problems.join('; '));
    worker = await startWorker({ cfg: cfg.cfg, awake, log: (m) => print(`${new Date().toTimeString().slice(0, 8)} ${m}`) });
    trouble = null;
    confirm();
  }

  const stop = async () => {
    const w = worker;
    worker = null;
    await w?.close();
  };

  async function end(code) {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    await serial(stop);
    fs.rmSync(pageFile, { force: true });
    await page.close();
    finish(code);
  }
  // the answer to the button goes out first
  const later = (code) => setTimeout(() => end(code), 200);

  async function apply() {
    const s = update.updateSettings(app, data);
    if (!s) return;
    working = 'Descarc actualizarea…';
    try {
      const release = await update.check(s);
      if (!release) return void (offered = null);
      await update.install(release, { root, data, app });
      print(`versiunea ${release.version} e pregatita: repornesc`);
      later(RESTART);
    } finally {
      working = null;
    }
  }

  async function look() {
    const s = update.updateSettings(app, data);
    if (!s || Date.now() - checkedAt < DAY) return;
    checkedAt = Date.now();
    try {
      offered = await update.check(s);
      if (offered) print(`exista versiunea ${offered.version}`);
    } catch (e) {
      print(`nu am putut cauta actualizari: ${e.message}`);
    }
  }

  /** A new Tailscale address (another network, a new invitation): listen there instead. */
  async function moved() {
    if (!worker) return;
    const { listen } = loadWorkerConfig(file).cfg;
    const ip = address();
    if (ip && isTailnet(listen) && ip !== listen) await stop();
  }

  async function tick() {
    if (ended || working) return;
    try {
      await serial(moved);
      await serial(start);
    } catch (e) {
      trouble = `Worker-ul nu porneste: ${e.message}`;
      print(trouble);
      // a new version that cannot start: end, so that Porneste.cmd goes back to the old one
      if (unconfirmed()) return end(1);
    }
    await look();
    if (offered && fs.existsSync(autoFile) && !(worker && (await worker.owner('GET', '/state')).busy)) await apply().catch((e) => print(`actualizare: ${e.message}`));
  }

  const need = () => {
    if (!worker) throw new HttpError(409, trouble ?? 'worker-ul nu ruleaza inca');
    return worker;
  };
  const pass = (key) => (body) => need().owner(...key.split(' '), body);
  const routes = {
    'GET /cluster': async () => (worker ? worker.owner('GET', '/cluster') : null),
    ...Object.fromEntries(['find', 'add', 'remove', 'job', 'emergency', 'lift'].map((k) => [`POST /cluster/${k}`, pass(`POST /cluster/${k}`)])),
    'POST /emergency/lift': pass('POST /emergency/lift'),
    'POST /emergency/allow': pass('POST /emergency/allow'),
    ...Object.fromEntries(['/session/start', '/session/end', '/session/join', '/session/refuse', '/session/leave', '/wake', '/wake/allow'].map((p) => [`POST ${p}`, pass(`POST ${p}`)])),
    // a Blender render sent to the cluster; the results come to <folder>/rezultate
    'POST /cluster/render': async ({ file: scene, frames, size, split, parts }) => {
      const m = /^\s*(\d+)\s*(?:(?:-|\.\.)\s*(\d+))?\s*$/.exec(String(frames ?? ''));
      if (!m) throw new HttpError(400, 'cadrele se scriu ca 1-240 sau 5');
      const blend = String(scene ?? '').trim().replace(/^"|"$/g, '');
      if (!/\.blend$/i.test(blend) || !fs.existsSync(blend)) throw new HttpError(400, 'scrie calea unui fisier .blend de pe acest PC');
      const title = path.basename(blend, path.extname(blend));
      // one frame in parts: more parts than PCs, so that a fast PC takes more of them and the picture is seen sooner
      if (split === 'samples' || split === 'tiles') {
        if (m[2] && m[2] !== m[1]) throw new HttpError(400, 'un singur cadru se imparte: scrie numarul lui');
        const n = Math.max(2, Math.min(64, Math.trunc(Number(parts)) || 8));
        const task = { kind: 'step', title: `${title} cadrul ${m[1]}`, step: { type: 'blender-render', args: { frames: m[1], mode: split }, vary: { param: 'part', values: Array.from({ length: n }, (_, k) => `${k + 1}/${n}`) }, inputs: [{ file: blend, as: 'scene.blend' }] } };
        return need().owner('POST', '/cluster/submit', { task, base: root, outRoot: path.join(root, 'rezultate') });
      }
      const task = {
        kind: 'step', title,
        step: { type: 'blender-render', args: { frames: `${m[1]}-${m[2] ?? m[1]}` }, split: { param: 'frames', size: Math.max(1, Math.trunc(Number(size) || 10)), sep: '..' }, inputs: [{ file: blend, as: 'scene.blend' }] },
      };
      return need().owner('POST', '/cluster/submit', { task, base: root, outRoot: path.join(root, 'rezultate') });
    },
    // one frame of a RadeonProRender scene: every PC renders all of it with its own seed, and they are added up
    'POST /cluster/rpr': async ({ file: scene, size, samples, parts }) => {
      const rprs = String(scene ?? '').trim().replace(/^"|"$/g, '');
      if (!/\.rprs$/i.test(rprs) || !fs.existsSync(rprs)) throw new HttpError(400, 'scrie calea unui fisier .rprs de pe acest PC');
      const m = /^\s*(\d{2,4})\s*[x×*]\s*(\d{2,4})\s*$/i.exec(String(size || '1280x720'));
      if (!m) throw new HttpError(400, 'marimea se scrie ca 1280x720');
      const n = Math.max(1, Math.min(64, Math.trunc(Number(parts)) || 8));
      const each = Math.max(1, Math.min(99999, Math.ceil((Math.trunc(Number(samples)) || 256) / n)));
      const title = path.basename(rprs, path.extname(rprs));
      const task = { kind: 'step', title, step: { type: 'aihub-render', args: { width: m[1], height: m[2], samples: String(each) }, vary: { param: 'seed', values: Array.from({ length: n }, (_, k) => String(k + 1)) }, inputs: [{ file: rprs, as: 'scene.rprs' }] } };
      return need().owner('POST', '/cluster/submit', { task, base: root, outRoot: path.join(root, 'rezultate') });
    },
    'POST /cluster/preview': pass('GET /cluster/preview'),
    'POST /cluster/video': pass('POST /cluster/video'),
    'GET /usage': async () => (worker ? worker.owner('GET', '/usage') : { usage: null }),
    'GET /state': async () => ({
      version: VERSION, trouble, working, noTailscale, auto: fs.existsSync(autoFile), autostart: atSignIn?.get() ?? null, update: offered?.version ?? null,
      worker: worker ? await worker.owner('GET', '/state') : null,
      requests: worker ? (await worker.owner('GET', '/requests')).requests : [],
      peers: worker ? (await worker.owner('GET', '/peers')).peers : [],
      log: worker ? (await worker.owner('GET', '/log')).lines : [],
      offers: fs.existsSync(file) ? offers(file) : null,
    }),
    ...Object.fromEntries(['POST /accept', 'POST /refuse', 'POST /revoke', 'POST /pause', 'POST /resume'].map((k) => [k, pass(k)])),
    'POST /offer': async ({ what, on, path: folder }) => {
      need();
      working = what === 'gpu' && on ? 'Pregatesc (prima data se descarca llama.cpp)…' : 'Salvez…';
      try {
        await serial(async () => {
          await setOffer(file, what, !!on, { path: typeof folder === 'string' && folder.trim() ? folder.trim() : undefined, env: process.env });
          await stop();
          await start();
        });
      } finally {
        working = null;
      }
      return offers(file);
    },
    'POST /auto': ({ on }) => {
      if (on) fs.writeFileSync(autoFile, '');
      else fs.rmSync(autoFile, { force: true });
    },
    'POST /autostart': ({ on }) => {
      if (!atSignIn) throw new HttpError(409, 'numai pe Windows');
      atSignIn.set(!!on);
    },
    'POST /update': apply,
    'POST /join': async ({ key }) => {
      if (!/^tskey-auth-[A-Za-z0-9_-]+$/.test(String(key ?? ''))) throw new HttpError(400, 'invitatia incepe cu tskey-auth-');
      const tmp = path.join(data, 'invite.tmp');
      try {
        fs.writeFileSync(tmp, key, { mode: 0o600 });
        await join(tmp);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    },
    'POST /stop': () => void later(0),
  };

  const page = await startPage({ routes });
  fs.writeFileSync(pageFile, JSON.stringify({ port: page.port, token: page.token }), { mode: 0o600 });
  const timer = setInterval(tick, every);
  print(`aihub worker ${VERSION}\nPagina ta: ${page.url}\nLasa fereastra deschisa: daca o inchizi, worker-ul se opreste.`);
  await tick();
  if (!ended) open(page.url);
  return { done, page, end, worker: () => worker };
}
