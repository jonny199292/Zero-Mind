// Installs the pinned llama.cpp build into <data>/llm/llama/<version>, and reads what its rpc-server prints.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { platformKey } from '../gpu/pins.js';
import { fetchPinned } from '../gpu/lupine.js';
import { unzip } from '../gpu/zip.js';
import { resolvePaths } from '../paths.js';
import { flushTree } from '../swarm/worker/update.js';
import { PINS, VERSION } from './pins.js';

export const llamaDir = (env = process.env) => path.join(resolvePaths({ env }).dir, 'llm', 'llama', VERSION);

function find(dir, name) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) {
      const f = find(p, name);
      if (f) return f;
    }
  }
  return null;
}

/** { version, rpcServer, llamaServer, llamaBench } with null for what is missing. */
export function installed(env = process.env, { platform = process.platform } = {}) {
  const exe = platform === 'win32' ? '.exe' : '';
  const bin = path.join(llamaDir(env), 'bin');
  return { version: VERSION, rpcServer: find(bin, `ggml-rpc-server${exe}`), llamaServer: find(bin, `llama-server${exe}`), llamaBench: find(bin, `llama-bench${exe}`) };
}

export async function install({ env = process.env, key = platformKey(), pins = PINS, run = spawnSync, ...opts } = {}) {
  const pin = pins[key];
  if (!pin) throw new Error(`no llama.cpp Vulkan build for ${key}`);
  const base = llamaDir(env);
  const file = await fetchPinned(pin, base, opts);
  const tmp = path.join(base, 'bin.new');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  if (pin.name.endsWith('.zip')) unzip(file, tmp);
  else {
    const r = run('tar', ['-xzf', file, '-C', tmp], { encoding: 'utf8', timeout: 300_000 });
    if (r.error || r.status !== 0) throw new Error(`tar: ${r.error?.message ?? r.stderr}`);
  }
  flushTree(tmp); // on disk before it counts as installed: a PC that loses power keeps empty files otherwise
  const bin = path.join(base, 'bin');
  fs.rmSync(bin, { recursive: true, force: true });
  fs.renameSync(tmp, bin);
  return installed(env);
}

/** rpc-server's start lines → { gpus } once it listens, else null. */
export function parseRpcLog(text) {
  if (!/^\s*endpoint\s*:/m.test(text)) return null;
  const devices = text.split(/^Devices:\s*$/m)[1] ?? '';
  const gpus = [...devices.matchAll(/^\s+\S+:\s+(.+?)\s+\((\d+) MiB, (\d+) MiB free\)/gm)].map((m) => ({ name: m[1], totalMb: Number(m[2]), freeMb: Number(m[3]) }));
  return { gpus };
}
export function probeRpc({ logFile }) {
  try {
    return parseRpcLog(fs.readFileSync(logFile, 'utf8').slice(0, 64 * 1024));
  } catch {
    return null;
  }
}
