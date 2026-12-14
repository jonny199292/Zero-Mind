// The asking side of pairing: find the workers on the tailnet, ask one, and keep the token it gives
// once its owner accepts.
import crypto from 'node:crypto';
import os from 'node:os';
import { WORKER_PORT } from '../common.js';
import { loadNodes, saveNode } from '../nodes.js';
import { codeOf, PAIR, PROTO } from './peers.js';
import { devices as tailscaleDevices } from './tailscale.js';

async function ask(url, { method = 'GET', headers, json, timeoutMs = 5000 } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body: json && JSON.stringify(json), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`no worker answers at ${new URL(url).host} (${e.cause?.code ?? e.name})`);
  }
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(String(out.error ?? `HTTP ${res.status}`).slice(0, 200));
  return out;
}

const hostOf = (url) => new URL(url).host;

/**
 * Every online device is asked whether it runs a worker. Returns { found, asked }.
 * What a worker says about itself is shown, never trusted: the id must be a plain name.
 */
export async function discover(env = process.env, { devices = tailscaleDevices, port = WORKER_PORT, timeoutMs = 2500 } = {}) {
  const online = (await devices()).filter((d) => d.online);
  const nodes = loadNodes(env).nodes;
  const found = await Promise.all(online.map(async (d) => {
    try {
      const h = await ask(`http://${d.ip}:${port}/hello`, { timeoutMs });
      if (h.aihub !== 'worker' || h.proto !== PROTO || !/^[\w-]{1,80}$/.test(String(h.id))) return null;
      return {
        ip: d.ip, port, id: h.id, name: d.name, os: d.os, self: d.self, version: String(h.version ?? '').slice(0, 20), pairing: h.pairing !== false,
        added: nodes.find((n) => hostOf(n.url) === `${d.ip}:${port}`)?.id ?? null,
      };
    } catch {
      return null;
    }
  }));
  return { found: found.filter(Boolean), asked: online.length };
}

/** A node id that is free, or the one this address already has. */
function nodeId(env, id, host) {
  const { nodes } = loadNodes(env);
  const same = nodes.find((n) => hostOf(n.url) === host);
  if (same) return same.id;
  let out = id;
  for (let i = 2; nodes.some((n) => n.id === out); i++) out = `${id}-${i}`;
  return out;
}

/**
 * Asks a worker to pair. Returns at once with the code to compare; `done` settles when its owner
 * answers: the worker's node id once added, or an error.
 */
export async function requestPair(env = process.env, { ip, port = WORKER_PORT, name = os.hostname(), pollMs = 2000, signal } = {}) {
  const base = `http://${ip}:${port}`;
  const hello = await ask(`${base}/hello`);
  if (hello.aihub !== 'worker' || !/^[\w-]{1,80}$/.test(String(hello.id))) throw new Error(`${ip} is not an aihub worker`);
  const secret = crypto.randomBytes(32).toString('hex');
  const { id } = await ask(`${base}/pair/request`, { method: 'POST', json: { secret, name } });
  const wait = async () => {
    const end = Date.now() + PAIR.ttlMs;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, pollMs));
      if (signal?.aborted) throw new Error('stopped waiting');
      let s;
      try {
        s = await ask(`${base}/pair/status?id=${encodeURIComponent(id)}`, { headers: { 'x-aihub-pair': secret } });
      } catch {
        continue; // the PC may sleep or restart: the request is still good until it expires
      }
      if (s.state === 'refused') throw new Error('refused on that PC');
      if (s.state === 'expired') throw new Error('the request expired on that PC: ask again');
      if (s.state === 'accepted') {
        const added = nodeId(env, hello.id, `${ip}:${port}`);
        saveNode(env, { id: added, url: base, token: s.token });
        return added;
      }
    }
    throw new Error('nobody answered in 10 minutes: ask again');
  };
  const done = wait();
  done.catch(() => {}); // the caller reads it when it wants to
  return { code: codeOf(secret), worker: hello.id, done };
}
