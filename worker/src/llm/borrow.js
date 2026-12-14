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

// --cors-origins: without it any web page open in a browser could use the model while it runs
export function serverArgs({ model, port, addresses, devices, extra = [] }) {
  return ['-m', model, '--host', '127.0.0.1', '--port', String(port), '--cors-origins', 'localhost', ...(addresses.length ? ['--rpc', addresses.join(',')] : []), '-ngl', '99', ...(devices?.length ? ['--device', devices.join(',')] : []), ...extra];
}
