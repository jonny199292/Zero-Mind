// Lupine (Apache-2.0, github.com/lupinemachines/lupine): CUDA over the network. This file installs the pinned release
// into <data>/gpu/lupine/<version> (nothing goes into System32 or driver folders), adds its hook to a Python you name,
// and reads the server's /metrics.
import { execFile, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePaths } from '../paths.js';
import { CUDA, PINS, platformKey, VERSION } from './pins.js';
import { unzip } from './zip.js';

export const gpuDir = (env = process.env) => path.join(resolvePaths({ env }).dir, 'gpu', 'lupine', VERSION);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Downloads one pinned file, refusing it when its hash differs. Kept in <dir>/downloads and reused. */
export async function fetchPinned(pin, dir, { fetchImpl = fetch, log = () => {} } = {}) {
  const file = path.join(dir, 'downloads', pin.name);
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === pin.sha256) return file;
  log(`downloading ${pin.name}`);
  const res = await fetchImpl(pin.url, { redirect: 'follow', signal: AbortSignal.timeout(600_000) });
  if (!res.ok) throw new Error(`${pin.name}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== pin.sha256) throw new Error(`${pin.name}: wrong sha256 ${got.slice(0, 16)}… (expected ${pin.sha256.slice(0, 16)}…): not installed`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return file;
}

/** The archive's own SHA256SUMS list must match what was unpacked. */
function checkSums(dir) {
  const list = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(list)) throw new Error(`${dir}: no SHA256SUMS in the archive`);
  for (const line of fs.readFileSync(list, 'utf8').split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)/.exec(line);
    if (m && sha256(fs.readFileSync(path.join(dir, m[2]))) !== m[1]) throw new Error(`${m[2]}: does not match the archive's SHA256SUMS`);
  }
}

/** Unpacks into a fresh folder and swaps it in, so a failed install leaves the old one as it was. */
async function place(pin, target, base, opts) {
  const zip = await fetchPinned(pin, base, opts);
  const tmp = `${target}.new`;
  fs.rmSync(tmp, { recursive: true, force: true });
  unzip(zip, tmp);
  checkSums(tmp);
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(tmp, target);
}

export async function install({ env = process.env, server = false, cuda = CUDA[0], key = platformKey(), pins = PINS, ...opts } = {}) {
  const p = pins[key];
  if (!p) throw new Error(`Lupine has no build for ${key}`);
  const base = gpuDir(env);
  await place(p.client, path.join(base, 'client'), base, opts);
  if (server) {
    if (!p.server[cuda]) throw new Error(`no Lupine server for ${key} with CUDA ${cuda} (${Object.keys(p.server).join(', ') || 'none'})`);
    await place(p.server[cuda], path.join(base, 'server'), base, opts);
  }
  return installed(env, { key, pins });
}

/** What is installed: { clientDir, serverExe } with null for what is missing. */
export function installed(env = process.env, { key = platformKey(), pins = PINS } = {}) {
  const p = pins[key];
  const base = gpuDir(env);
  const clientDir = p ? path.join(base, 'client', p.client.dir) : null;
  const exe = p?.serverExe ? path.join(base, 'server', p.serverExe) : null;
  return { version: VERSION, clientDir: clientDir && fs.existsSync(clientDir) ? clientDir : null, serverExe: exe && fs.existsSync(exe) ? exe : null };
}

// The hook runs at Python start through a .pth file, so it needs no PYTHONPATH (embedded Pythons ignore it) and never
// shadows the program's own sitecustomize. It does nothing outside `aihub gpu run`.
export const HOOK = `# written by \`aihub gpu install --python\`: binds Lupine before the program touches CUDA, only inside \`aihub gpu run\`
import os, sys
if os.environ.get("AIHUB_GPU") == "1" and os.environ.get("LUPINE_SERVER"):
    try:
        import lupine
        lupine.connect()
    except Exception as e:
        sys.stderr.write(f"aihub gpu: could not bind the Lupine client: {e}\\n")
`;

export function writeHook(site) {
  fs.writeFileSync(path.join(site, 'aihub_gpu_hook.py'), HOOK);
  fs.writeFileSync(path.join(site, 'aihub_gpu_hook.pth'), 'import aihub_gpu_hook\n');
}

/** Puts the pinned `lupine` wheel and the hook into the named Python's site-packages. */
export async function installPython(python, { env = process.env, key = platformKey(), pins = PINS, run = spawnSync, fetchImpl = fetch, log = () => {} } = {}) {
  const w = pins[key]?.wheel;
  if (!w) throw new Error(`no lupine wheel for ${key}`);
  const py = (args, what) => {
    const r = run(python, args, { encoding: 'utf8', windowsHide: true, timeout: 600_000 });
    if (r.error || r.status !== 0) throw new Error(`${what}: ${(r.error?.message ?? r.stderr ?? '').trim().split('\n').pop() || `exit ${r.status}`}`);
    return r.stdout.trim();
  };
  const site = py(['-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])'], `cannot run ${python}`);
  const meta = await fetchImpl(`https://pypi.org/pypi/lupine/${VERSION}/json`, { signal: AbortSignal.timeout(60_000) });
  if (!meta.ok) throw new Error(`PyPI: HTTP ${meta.status}`);
  const url = (await meta.json()).urls?.find((u) => u.filename === w.name)?.url;
  if (!url) throw new Error(`PyPI has no ${w.name}`);
  const file = await fetchPinned({ ...w, url }, gpuDir(env), { fetchImpl, log });
  // a venv made by uv has no pip: Python's own ensurepip adds it
  if (run(python, ['-m', 'pip', '--version'], { windowsHide: true, timeout: 60_000 }).status !== 0) py(['-m', 'ensurepip'], 'cannot add pip');
  py(['-m', 'pip', 'install', '--no-deps', '--no-index', '--force-reinstall', file], 'pip install');
  writeHook(site);
  return { python, site };
}

/** The server's /metrics text → { nvmlUp, gpus: [{ index, name, totalMb, freeMb, util }] }. */
export function parseMetrics(text) {
  const gpus = new Map();
  const gpu = (labels) => {
    const get = (k) => new RegExp(`(?:^|,)${k}="((?:[^"\\\\]|\\\\.)*)"`).exec(labels)?.[1];
    const index = Number(get('device_index'));
    if (!gpus.has(index)) gpus.set(index, { index, name: get('device_type') ?? null, totalMb: null, usedMb: null, util: null });
    return gpus.get(index);
  };
  let nvmlUp = false;
  for (const line of String(text).split('\n')) {
    const m = /^(lupine_[a-z_]+)(?:\{(.*)\})?\s+(\S+)/.exec(line);
    if (!m) continue;
    const [, name, labels = '', v] = m;
    if (name === 'lupine_monitor_nvml_up') nvmlUp = v === '1';
    else if (name === 'lupine_host_gpu_memory_total_bytes') gpu(labels).totalMb = Math.round(Number(v) / 1048576);
    else if (name === 'lupine_host_gpu_memory_used_bytes') gpu(labels).usedMb = Math.round(Number(v) / 1048576);
    else if (name === 'lupine_host_gpu_utilization_percent') gpu(labels).util = Number(v);
  }
  const list = [...gpus.values()].sort((a, b) => a.index - b.index).map(({ usedMb, ...g }) => ({ ...g, freeMb: g.totalMb !== null && usedMb !== null ? g.totalMb - usedMb : null }));
  return { nvmlUp, gpus: list };
}

/** /metrics of a server (or of a lender's relay), or null when it does not answer. */
export async function readMetrics(address, { timeoutMs = 3000 } = {}) {
  const get = (p) => fetch(`http://${address}${p}`, { signal: AbortSignal.timeout(timeoutMs), headers: { connection: 'close' } });
  try {
    const r = await get('/metrics');
    if (r.ok) return parseMetrics(await r.text());
    // Lupine builds /metrics only on Linux: a Windows server answers 404 there, and "lupine" on /
    const root = await get('/');
    return root.ok && (await root.text()).trim() === 'lupine' ? { nvmlUp: false, gpus: [] } : null;
  } catch {
    return null;
  }
}

/** `nvidia-smi --query-gpu=name,memory.total,memory.free --format=csv,noheader,nounits` → gpus. */
export function parseSmi(text) {
  return [...String(text).matchAll(/^(.+?), *(\d+), *(\d+) *\r?$/gm)].map((m, index) => ({ index, name: m[1], totalMb: Number(m[2]), freeMb: Number(m[3]), util: null }));
}
export function smiGpus() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 5000 }, (e, out) => resolve(e ? [] : parseSmi(out)));
  });
}
