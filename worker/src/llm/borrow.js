// The borrower side of llama.cpp RPC: which lenders take part, and the llama-server command that uses them.
import net from 'node:net';
import { rankLenders, usable } from '../gpu/borrow.js';

/** The named lenders, or every one that is ready and not already serving someone. Most free VRAM first. */
export function chooseRpc(list, { nodes } = {}) {
  if (nodes?.length) {
    return nodes.map((id) => {
      const l = list.find((x) => x.id === id);
      if (!l || !usable(l)) throw new Error(`${id} is not lending right now (aihub llm list)`);
      if (l.borrowers) throw new Error(`${id} is already serving another PC`);
      return l;
    });
  }
  const free = rankLenders(list.filter((l) => usable(l) && !l.borrowers));
  if (!free.length) throw new Error('no PC is lending for llama.cpp right now (aihub llm list)');
  return free;
}

/** Whether the lender takes the connection: its relay closes a refused one at once. */
export function answers(address, { holdMs = 500, timeoutMs = 4000 } = {}) {
  const [host, port] = address.split(':');
  return new Promise((resolve) => {
    let hold = null;
    const s = net.connect({ host, port: Number(port) });
    const done = (v) => (clearTimeout(hold), s.destroy(), resolve(v));
    s.setTimeout(timeoutMs, () => done(false));
    s.on('connect', () => (hold = setTimeout(() => done(true), holdMs)));
    s.on('error', () => done(false)).on('close', () => done(false));
  });
}

/** The dedicated cards in what rpc-server prints when it loads, or [] when there is nothing to leave out:
 * an integrated GPU beside a dedicated one only slows the model down (measured: 13 against 109 tokens/s). */
export function dedicatedCards(text) {
  const all = [...String(text).matchAll(/ggml_vulkan: (\d+) = .*\| uma: ([01]) /g)];
  const own = all.filter((m) => m[2] === '0').map((m) => `Vulkan${m[1]}`);
  return own.length < all.length ? own : [];
}

/** The RPC device names in `llama-server --list-devices` output. */
export const rpcDevices = (text) => [...String(text).matchAll(/^\s*(RPC\d+):/gm)].map((m) => m[1]);

/** This PC's own devices in the same output (Vulkan0, CUDA0…). */
export const localDevices = (text) => [...String(text).matchAll(/^\s*((?!RPC)[A-Za-z]+\d+):/gm)].map((m) => m[1]);

/** "all", "none" or a number of layers on the graphics cards → what -ngl takes. */
export function gpuLayers(layers) {
  if (layers === undefined || layers === null || layers === '' || layers === 'all') return '99';
  if (layers === 'none') return '0';
  if (!/^\d{1,3}$/.test(String(layers))) throw new Error('layers is all, none or a number');
  return String(Number(layers));
}

/** A context length as -c takes it, or nothing for the model's own. */
export function contextArgs(ctx) {
  if (ctx === undefined || ctx === null || ctx === '') return [];
  if (!/^\d{3,7}$/.test(String(ctx))) throw new Error('context is a number of tokens, 100 or more');
  return ['-c', String(Number(ctx))];
}

/** Whether a model of this size goes into that much free card memory: the file plus room to work in. */
export const fits = (bytes, freeMb) => bytes * 1.1 + 512 * 1048576 <= freeMb * 1048576;

// --cors-origins: without it any web page open in a browser could use the model while it runs
export function serverArgs({ model, port, addresses, devices, ctx, layers, extra = [] }) {
  return ['-m', model, '--host', '127.0.0.1', '--port', String(port), '--cors-origins', 'localhost', ...(addresses.length ? ['--rpc', addresses.join(',')] : []), '-ngl', gpuLayers(layers), ...contextArgs(ctx), ...(devices?.length ? ['--device', devices.join(',')] : []), ...extra];
}
