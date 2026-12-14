// The borrower side: find lenders, pick the best, and build the environment that makes a program use their GPUs.
import fs from 'node:fs';
import path from 'node:path';
import { call, loadNodes } from '../swarm/nodes.js';

/** Fewest borrowers first, then the most free VRAM. */
export const rankLenders = (list) => [...list].sort((a, b) => a.borrowers - b.borrowers || (b.vramFreeMb ?? 0) - (a.vramFreeMb ?? 0) || a.id.localeCompare(b.id));

/** The swarm workers that can lend, from their /health. field: 'lend' (Lupine) or 'rpc' (llama.cpp). */
export async function findLenders(env = process.env, { nodes = loadNodes(env).nodes, request = call, field = 'lend' } = {}) {
  const found = await Promise.all(nodes.filter((n) => n.enabled).map(async (n) => {
    try {
      const h = await request(n, 'GET', '/health', { timeoutMs: 4000 });
      if (!h[field]) return null;
      return { id: n.id, address: `${new URL(n.url).hostname}:${h[field].port}`, paused: h.paused, ...h[field] };
    } catch {
      return null;
    }
  }));
  return found.filter(Boolean);
}

export const usable = (l) => l.up && !l.draining && !l.paused;

/** Enough lenders for `gpus` GPUs (a lender shows all of its own). */
export function chooseLenders(list, { gpus = 1, node } = {}) {
  let pool = list.filter(usable);
  if (node) {
    pool = pool.filter((l) => l.id === node);
    if (!pool.length) throw new Error(`${node} is not lending right now (aihub gpu list)`);
  }
  if (!pool.length) throw new Error('no PC is lending a GPU right now (aihub gpu list)');
  const picked = [];
  let have = 0;
  for (const l of rankLenders(pool)) {
    if (have >= gpus) break;
    picked.push(l);
    have += Math.max(1, l.gpus?.length ?? 1);
  }
  if (have < gpus) throw new Error(`only ${have} GPU(s) are on offer, ${gpus} asked for`);
  return picked;
}

export const isPython = (cmd) => /^(python(\d+(\.\d+)?)?w?|py)(\.exe)?$/i.test(path.basename(String(cmd)));
/** A PC with an NVIDIA driver loads its own nvcuda.dll before anything on PATH. */
export const hasNvidiaDriver = (env = process.env, platform = process.platform) =>
  platform === 'win32'
    ? fs.existsSync(path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'nvcuda.dll'))
    : fs.existsSync('/dev/nvidiactl');

/** The environment for one program. servers: ['100.x.y.z:14834', …]. Returns { env, set, notes }. */
export function borrowEnv(servers, { env = process.env, clientDir = null, platform = process.platform, nvidia = hasNvidiaDriver(env, platform) } = {}) {
  const set = { LUPINE_SERVER: servers.join(','), AIHUB_GPU: '1' };
  const notes = [];
  if (clientDir && !nvidia) {
    const name = platform === 'win32' ? Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH' : 'LD_LIBRARY_PATH';
    set[name] = [clientDir, env[name]].filter(Boolean).join(platform === 'win32' ? ';' : ':');
  } else if (nvidia) notes.push("this PC has an NVIDIA driver: native programs load it first; Python programs (with `aihub gpu install --python`) use the borrowed GPU");
  else notes.push('the Lupine client is not installed: run `aihub gpu install` (native programs need it)');
  return { env: { ...env, ...set }, set, notes };
}
