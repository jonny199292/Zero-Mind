#!/usr/bin/env node
// aihub-worker: the swarm worker on one PC. It runs only what its own worker.json allows.
//   aihub-worker run --root <dir>  what Porneste.cmd starts: worker and owner's page, all kept in <dir>
//   aihub-worker remove --root <dir>   what Sterge-tot.cmd runs: stops it and deletes what it made there
//   aihub-worker init --listen <tailscale address> [--work-dir D:/aihub-worker]   write worker.json and a token
//   aihub-worker start            run it (Ctrl+C stops it)
//   aihub-worker pause [--now] | resume   take no new items (for gaming), or take them again; --now also cuts GPU borrowers (Lupine and llama.cpp RPC)
//   aihub-worker gpu setup        what lending this PC's GPU needs, and the firewall rule (docs/gpu.md)
//   aihub-worker status           what it is doing
//   aihub-worker token            the token to give the dispatcher (aihub swarm add)
//   aihub-worker requests         who asks to be paired with this PC, with the 6 digit code to compare
//   aihub-worker accept <id> | reject <id>   answer a request (the worker must be running)
//   aihub-worker peers | revoke <id|name>    the PCs you accepted, and removing one
//   aihub-worker offer [gpu|blender|comfy|rpr on|off] [--path p] [--json]   what this PC does for others (restart after)
//   aihub-worker add <tailscale address>     ask that PC to take this one's jobs (its owner accepts)
//   aihub-worker submit <task.json>          send a job to the cluster (docs/cluster.md)
//   aihub-worker jobs | job pause|resume|cancel <id>
//   aihub-worker session [1|3|end|join <id>|refuse <id>|leave <id>]   a timed cluster session
//   aihub-worker log [--lines n]  who asked for what, and what was done (tokens are never written there)
// --config <file> picks another worker.json (default: <data>/worker/worker.json).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { keepAwake } from '../src/awake.js';
import { hasNvidiaDriver } from '../src/gpu/borrow.js';
import { exposedNotice, otherFirewall } from '../src/gpu/firewall.js';
import { LUPINE_PORT, RELAY_PORT } from '../src/gpu/lender.js';
import { installed } from '../src/gpu/lupine.js';
import { resolvePaths } from '../src/paths.js';
import { workerLog } from '../src/swarm/pair/log.js';
import { Peers } from '../src/swarm/pair/peers.js';
import { offers, setOffer } from '../src/swarm/worker/offer.js';
import { removeWorker } from '../src/swarm/worker/remove.js';
import { isTailnet, tailnetAddress, tokenFrom, WORKER_PORT } from '../src/swarm/common.js';
import { initConfig, runPortable } from '../src/swarm/worker/run.js';
import { loadWorkerConfig, startWorker } from '../src/swarm/worker/server.js';

const { values: o, positionals: [cmd, sub, third] } = parseArgs({
  allowPositionals: true, strict: false,
  options: { config: { type: 'string' }, listen: { type: 'string' }, 'work-dir': { type: 'string' }, id: { type: 'string' }, now: { type: 'boolean' }, lines: { type: 'string' }, path: { type: 'string' }, root: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
});
const RULE = 'aihub: block Lupine port from the network';
const file = path.resolve(o.config ?? path.join(resolvePaths().dir, 'worker', 'worker.json'));

function load() {
  if (!fs.existsSync(file)) throw new Error(`no ${file}: run \`aihub-worker init\` first`);
  const { cfg, problems } = loadWorkerConfig(file);
  if (problems.length) throw new Error(`${file}:\n  ${problems.join('\n  ')}`);
  return cfg;
}

async function local(method, p) {
  const cfg = load();
  const r = await fetch(`http://${cfg.listen}:${cfg.port}${p}`, { method, headers: { authorization: `Bearer ${tokenFrom(cfg.tokenFile, { create: false })}` }, signal: AbortSignal.timeout(5000) });
  return r.json();
}

/** A call through the owner's door of the running worker (<dir>/admin.json). */
async function owner(method, p, json, timeoutMs = 5000) {
  const dir = path.dirname(load().tokenFile);
  let door;
  try {
    door = JSON.parse(fs.readFileSync(path.join(dir, 'admin.json'), 'utf8'));
  } catch {
    throw new Error('the worker is not running: aihub-worker start');
  }
  const r = await fetch(`http://127.0.0.1:${door.port}${p}`, {
    method, headers: { authorization: `Bearer ${door.token}` }, body: json && JSON.stringify(json), signal: AbortSignal.timeout(timeoutMs),
  }).catch(() => {
    throw new Error('the worker is not running: aihub-worker start');
  });
  const out = await r.json();
  if (!r.ok) throw new Error(out.error);
  return out;
}

/** Peers and the log are files: these work with the worker stopped too. */
function records() {
  const dir = path.dirname(load().tokenFile);
  const log = workerLog(dir);
  return { log, peers: new Peers({ dir, log }) };
}

/** Checks what lending needs and prints the rule that keeps Lupine's port off the network. It changes nothing. */
async function gpuSetup(cfg) {
  const i = installed();
  const exe = cfg.gpu?.exe ?? i.serverExe;
  const port = cfg.gpu?.serverPort ?? LUPINE_PORT;
  console.log(`lending in worker.json: ${cfg.gpu?.lend ? 'on' : 'off: add "gpu": { "lend": true }'}`);
  console.log(`Lupine server: ${exe && fs.existsSync(exe) ? exe : 'not installed: aihub gpu install --server'}`);
  console.log(`NVIDIA driver: ${hasNvidiaDriver() ? 'found' : 'NOT found: only a PC with an NVIDIA GPU can lend'}`);
  const other = await otherFirewall();
  if (other) console.log(cfg.gpu?.portBlocked ? `${other} is the firewall here; "portBlocked": true says TCP ${port} is blocked in it` : exposedNotice(other, port));
  else if (process.platform === 'win32') {
    const has = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `[bool](Get-NetFirewallRule -DisplayName '${RULE}' -ErrorAction SilentlyContinue)`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    console.log(`firewall rule "${RULE}": ${has.stdout?.trim() === 'True' ? 'present' : 'MISSING. Run this once in an Administrator PowerShell:'}`);
    if (has.stdout?.trim() !== 'True') console.log(`  New-NetFirewallRule -DisplayName '${RULE}' -Direction Inbound -Protocol TCP -LocalPort ${port} -Action Block`);
  } else if (process.platform !== 'win32') {
    console.log(`block Lupine's port from the network once (it stays reachable on this PC):\n  sudo iptables -I INPUT ! -i lo -p tcp --dport ${port} -j DROP`);
  }
  console.log(`then add the Tailscale ACL port ${cfg.gpu?.port ?? RELAY_PORT} (docs/gpu.md), and check from the dispatcher's PC: aihub swarm check ${cfg.id}`);
}

async function main() {
  if (!cmd || o.help) {
    return console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  }
  if (cmd === 'init') {
    if (fs.existsSync(file)) throw new Error(`${file} exists already; edit it, or remove it first`);
    const listen = o.listen ?? tailnetAddress();
    if (!listen || (!isTailnet(listen) && listen !== '127.0.0.1')) throw new Error('no Tailscale address found: connect Tailscale first, or pass --listen 100.x.y.z');
    const workDir = path.resolve(o['work-dir'] ?? path.join(path.dirname(file), 'work'));
    const id = o.id ?? (process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'worker').toLowerCase().replace(/[^\w-]/g, '-');
    initConfig(file, { listen, workDir, id });
    console.log(`wrote ${file}\n  id ${id}, listening on ${listen}:${WORKER_PORT}, work folder ${workDir}`);
    console.log('next: add ComfyUI and step types to it if you want them, then `aihub-worker start`');
    console.log('to connect the other PC: it looks for this one (aihub swarm discover) and asks; you answer with `aihub-worker requests` and `accept`');
    return;
  }
  if (cmd === 'run') {
    if (!o.root) throw new Error('usage: aihub-worker run --root <the folder with Porneste.cmd>');
    const root = path.resolve(o.root);
    // everything it writes and fetches stays in the folder
    process.env.AIHUB_HOME = path.join(root, 'data');
    const r = await runPortable({ root, app: path.dirname(path.dirname(fileURLToPath(import.meta.url))), awake: keepAwake({ log: console.log }) });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => r.end?.(0));
    process.exit(await r.done);
  }
  if (cmd === 'remove') {
    if (!o.root) throw new Error('usage: aihub-worker remove --root <the folder with Porneste.cmd>');
    return removeWorker({ root: path.resolve(o.root) });
  }
  if (cmd === 'add') {
    if (!sub) throw new Error('usage: aihub-worker add <tailscale address>');
    const r = await owner('POST', '/cluster/add', { ip: sub }, 30_000);
    console.log(`asked ${r.worker}. Code: ${r.code}. Its owner accepts there (waiting up to 10 minutes)...`);
    for (;;) {
      await new Promise((done) => setTimeout(done, 2000));
      const p = (await owner('GET', '/cluster')).pairing[sub];
      if (p.state === 'added') return console.log(`added: ${p.note}`);
      if (p.state === 'failed') throw new Error(p.note);
    }
  }
  if (cmd === 'submit') {
    if (!sub) throw new Error('usage: aihub-worker submit <task.json>');
    const taskFile = path.resolve(sub);
    const r = await owner('POST', '/cluster/submit', { task: JSON.parse(fs.readFileSync(taskFile, 'utf8')), base: path.dirname(taskFile) }, 600_000);
    return console.log(`job ${r.job}: ${r.pieces} piece(s) on ${r.pcs} PC(s); results come to ${r.out}`);
  }
  if (cmd === 'session') {
    const minutes = { 1: 60, 3: 180 }[sub];
    if (minutes) await owner('POST', '/session/start', { minutes }, 30_000);
    else if (sub === 'end') await owner('POST', '/session/end', {}, 30_000);
    else if (['join', 'refuse', 'leave'].includes(sub)) await owner('POST', `/session/${sub}`, { id: third });
    else if (sub) throw new Error('usage: aihub-worker session [1 | 3 | end | join <id> | refuse <id> | leave <id>]');
    const { session: s } = await owner('GET', '/cluster');
    const till = (t) => new Date(t).toTimeString().slice(0, 5);
    if (s.mine) console.log(`your session, until ${till(s.mine.until)}: ${s.mine.joined.map((j) => `${j.name} (${j.give.join(', ')})`).join(', ') || 'nobody joined yet'}`);
    for (const i of s.invites) console.log(`${i.id}  ${i.state.padEnd(7)} ${i.name}, until ${till(i.until)}${i.give.length ? `, giving ${i.give.join(', ')}` : ''}`);
    return s.mine || s.invites.length ? undefined : console.log('no session');
  }
  if (cmd === 'jobs') {
    const { jobs } = await owner('GET', '/cluster');
    for (const j of jobs) console.log(`${j.id}  ${j.state.padEnd(10)} ${j.done}/${j.total}  ${j.title}${j.mine ? '' : ` (from ${j.from})`}${j.note ? `  [${j.note}]` : ''}`);
    return jobs.length ? undefined : console.log('no jobs');
  }
  if (cmd === 'job') {
    const r = await owner('POST', '/cluster/job', { id: third, action: sub }, 60_000);
    return console.log(`${r.id}: ${r.state}`);
  }
  if (cmd === 'token') return console.log(tokenFrom(load().tokenFile, { create: false }));
  if (cmd === 'start') {
    const cfg = load();
    const w = await startWorker({ cfg, awake: keepAwake({ log: console.log }), log: (m) => console.log(`${new Date().toTimeString().slice(0, 8)} ${m}`) });
    const stop = () => w.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }
  if (cmd === 'pause' || cmd === 'resume') {
    const cfg = load();
    const pf = path.join(cfg.workDir, 'paused');
    // works even when the worker is not running
    if (cmd === 'pause') fs.mkdirSync(cfg.workDir, { recursive: true }), fs.writeFileSync(pf, `${o.now ? 'now ' : ''}${new Date().toISOString()}`);
    else fs.rmSync(pf, { force: true });
    const gpu = cfg.gpu?.lend || cfg.rpc ? (o.now ? '; GPU borrowers are cut now' : '; GPU borrowers finish, then the VRAM is freed (--now cuts them)') : '';
    return console.log(cmd === 'pause' ? `paused: no new items; one already running finishes${gpu}` : 'resumed');
  }
  if (cmd === 'status') {
    const h = await local('GET', '/health');
    return console.log(JSON.stringify(h, null, 2));
  }
  if (cmd === 'offer') {
    if (!fs.existsSync(file)) throw new Error(`no ${file}: run \`aihub-worker init\` first`);
    if (sub && !['on', 'off'].includes(third)) throw new Error('usage: aihub-worker offer gpu|blender|comfy|rpr on|off [--path p]');
    const state = sub ? await setOffer(file, sub, third === 'on', { path: o.path }) : offers(file);
    if (o.json) return console.log(JSON.stringify(state));
    console.log(`graphics card for models: ${state.gpu ? 'yes' : 'no'}`);
    console.log(`Blender renders: ${state.blender ?? `no${state.blenderFound ? ` (found ${state.blenderFound})` : ''}`}`);
    console.log(`ComfyUI: ${state.comfy ?? 'no'}`);
    return sub ? console.log('restart the worker for this to count') : undefined;
  }
  if (cmd === 'requests') {
    const { requests } = await owner('GET', '/requests');
    if (!requests.length) return console.log('nobody is asking');
    for (const r of requests) console.log(`${r.id}  code ${r.code}  ${r.name}  (${r.login}, ${r.ip})`);
    return console.log('accept only if the code matches the one they see: aihub-worker accept <id>');
  }
  if (cmd === 'accept' || cmd === 'reject') {
    if (!sub) throw new Error(`usage: aihub-worker ${cmd} <id> (aihub-worker requests)`);
    const r = await owner('POST', cmd === 'accept' ? '/accept' : '/refuse', { id: sub });
    return console.log(cmd === 'accept' ? `accepted ${r.name} (${r.login}); remove it with: aihub-worker revoke ${r.id}` : 'refused');
  }
  if (cmd === 'peers') {
    const list = records().peers.list();
    if (!list.length) return console.log('no paired PCs');
    for (const p of list) console.log(`${p.id}  ${p.name}  (${p.login})  since ${p.paired.slice(0, 10)}`);
    return;
  }
  if (cmd === 'revoke') {
    if (!sub) throw new Error('usage: aihub-worker revoke <id|name>');
    records().peers.revoke(sub);
    return console.log('removed: its token no longer works');
  }
  if (cmd === 'log') {
    for (const e of records().log.read({ limit: Number(o.lines) || 50 })) console.log(`${e.ts.slice(0, 19).replace('T', ' ')}  ${e.type.padEnd(8)} ${e.login ? `${e.login}: ` : ''}${e.text}`);
    return;
  }
  if (cmd === 'gpu' && sub === 'setup') return gpuSetup(load());
  throw new Error(`unknown command ${cmd} (run, remove, init, start, pause, resume, status, token, requests, accept, reject, peers, revoke, offer, add, submit, jobs, job, session, log, gpu setup)`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
