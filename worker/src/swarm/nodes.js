// The dispatcher's list of workers (<data>/swarm/nodes.json) and the calls it makes to them.
//   { "nodes": [ { "id": "andrei-pc", "url": "http://100.64.0.12:7790", "tokenFile": "tokens/andrei-pc",
//                  "slots": 1, "tags": ["nvidia"], "enabled": true } ] }
// tokenFile is relative to <data>/swarm. A worker's address must be on Tailscale (100.64.0.0/10) or this PC;
// a home network one is taken only for a node added with --lan (no encryption there).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../jobs/checkpoint.js';
import { resolvePaths } from '../paths.js';
import { hashFile, ID_RE, isLocal, isPrivate, isTailnet, readToken } from './common.js';

export const swarmDir = (env = process.env) => path.join(resolvePaths({ env }).dir, 'swarm');
export const nodesFile = (env) => path.join(swarmDir(env), 'nodes.json');

/** Why a worker URL is refused, or null. */
export function urlRefusal(url, { lan = false } = {}) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'not a URL';
  }
  if (u.protocol !== 'http:') return 'must be http:// (Tailscale already encrypts the link)';
  if (lan && isPrivate(u.hostname)) return null;
  if (!isTailnet(u.hostname) && !isLocal(u.hostname)) return `${u.hostname} is not a Tailscale address (100.64.0.0/10) or this PC`;
  return null;
}

/** Reads nodes.json → { nodes: [...with token], errors }. */
export function loadNodes(env = process.env) {
  const dir = swarmDir(env);
  const errors = [];
  let raw = { nodes: [] };
  try {
    raw = JSON.parse(fs.readFileSync(nodesFile(env), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') errors.push(`nodes.json: ${e.message}`);
  }
  const nodes = [];
  for (const n of Array.isArray(raw.nodes) ? raw.nodes : []) {
    if (!ID_RE.test(String(n?.id ?? ''))) {
      errors.push(`node ${n?.id}: bad id`);
      continue;
    }
    const why = urlRefusal(n.url, { lan: n.lan === true });
    if (why) {
      errors.push(`node ${n.id}: ${why}`);
      continue;
    }
    let token = null;
    const tokenFile = path.resolve(dir, n.tokenFile ?? `tokens/${n.id}`);
    try {
      token = fs.readFileSync(tokenFile, 'utf8').trim();
    } catch {
      errors.push(`node ${n.id}: no token file (aihub swarm add ${n.id} ${n.url} --token-file <file>)`);
    }
    nodes.push({ id: n.id, url: n.url.replace(/\/+$/, ''), token, tokenFile, slots: Math.max(1, Number(n.slots) || 1), tags: Array.isArray(n.tags) ? n.tags.map(String) : [], enabled: n.enabled !== false && !!token });
  }
  return { nodes, errors };
}

/** Adds or replaces a node in nodes.json, its token in a private file. */
export function saveNode(env, { id, url, token, slots, tags, enabled, lan }) {
  if (!ID_RE.test(String(id ?? ''))) throw new Error('bad node id: letters, digits, - and _');
  const why = urlRefusal(url, { lan });
  if (why) throw new Error(`url ${why}`);
  if (!/^\S{32,}$/.test(String(token ?? ''))) throw new Error('the token must be the one aihub-worker printed (64 characters)');
  const dir = swarmDir(env);
  fs.mkdirSync(path.join(dir, 'tokens'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'tokens', id), token.trim() + '\n', { mode: 0o600 });
  let raw = { nodes: [] };
  try {
    raw = JSON.parse(fs.readFileSync(nodesFile(env), 'utf8'));
  } catch {}
  const list = (raw.nodes ?? []).filter((n) => n.id !== id);
  list.push({ id, url, tokenFile: `tokens/${id}`, slots: slots ?? 1, tags: tags ?? [], enabled: enabled !== false, ...(lan && { lan: true }) });
  writeAtomic(nodesFile(env), { ...raw, nodes: list });
}

/** Turns a node on or off without touching its token. */
export function setNodeEnabled(env, id, enabled) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(nodesFile(env), 'utf8'));
  } catch {
    return false;
  }
  const node = raw.nodes?.find((n) => n.id === id);
  if (!node) return false;
  node.enabled = !!enabled;
  writeAtomic(nodesFile(env), raw);
  return true;
}

export function removeNode(env, id) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(nodesFile(env), 'utf8'));
  } catch {
    return false;
  }
  const before = raw.nodes?.length ?? 0;
  raw.nodes = (raw.nodes ?? []).filter((n) => n.id !== id);
  writeAtomic(nodesFile(env), raw);
  fs.rmSync(path.join(swarmDir(env), 'tokens', id), { force: true });
  return raw.nodes.length < before;
}

export class WorkerError extends Error {
  constructor(message, { status = 0, body = {}, network = false } = {}) {
    super(message);
    Object.assign(this, { status, body, network });
  }
}

/** One call to a worker. Network failures have network: true; refusals carry the worker's status and body. */
export async function call(node, method, p, { json, body, timeoutMs = 10_000, raw = false, headers = {} } = {}) {
  let res;
  // read on every call: a long-running dispatcher picks up a changed token
  const token = (node.tokenFile && readToken(node.tokenFile)) || node.token;
  try {
    res = await fetch(node.url + p, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : body,
      ...(body && typeof body !== 'string' && !Buffer.isBuffer(body) ? { duplex: 'half' } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new WorkerError(`${node.id}: cannot reach ${node.url} (${e.cause?.code ?? e.name ?? e.message})`, { network: true });
  }
  if (raw) return res;
  const text = method === 'HEAD' ? '' : await res.text();
  let j = {};
  try {
    j = text ? JSON.parse(text) : {};
  } catch {}
  if (!res.ok) throw new WorkerError(`${node.id}: ${j.error ?? `HTTP ${res.status}`}`, { status: res.status, body: j });
  return j;
}

/** File hashes, cached by path, size and time, so a big input is hashed once. */
export class Hashes {
  constructor(file) {
    this.file = file;
    try {
      this.map = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      this.map = {};
    }
  }

  async of(p) {
    const st = fs.statSync(p);
    const k = `${p}|${st.size}|${st.mtimeMs}`;
    if (this.map[k]) return this.map[k];
    const h = await hashFile(p);
    for (const old of Object.keys(this.map)) if (old.startsWith(`${p}|`)) delete this.map[old];
    this.map[k] = h;
    try {
      writeAtomic(this.file, this.map);
    } catch {}
    return h;
  }
}

/** Sends a file to a worker's cache unless it already has it. Returns true when it was sent. */
export async function ensureBlob(node, file, sha) {
  try {
    await call(node, 'HEAD', `/blobs/${sha}`, { timeoutMs: 10_000 });
    return false;
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  const size = fs.statSync(file).size;
  await call(node, 'PUT', `/blobs/${sha}`, { body: fs.createReadStream(file), headers: { 'content-type': 'application/octet-stream', 'content-length': String(size) }, timeoutMs: Math.max(60_000, size / 1024) });
  return true;
}

/** Downloads one output into `to`, checking its size and hash. */
export async function fetchOutput(node, item, out, to) {
  const res = await call(node, 'GET', `/files/${encodeURIComponent(item)}/${out.name.split('/').map(encodeURIComponent).join('/')}`, { raw: true, timeoutMs: Math.max(60_000, out.size / 512) });
  if (!res.ok) throw new WorkerError(`${node.id}: output ${out.name}: HTTP ${res.status}`, { status: res.status });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.${crypto.randomBytes(4).toString('hex')}.part`;
  const h = crypto.createHash('sha256');
  const w = fs.createWriteStream(tmp);
  let n = 0;
  try {
    for await (const c of res.body) {
      n += c.length;
      h.update(c);
      if (!w.write(c)) await new Promise((r) => w.once('drain', r));
    }
    await new Promise((r, j) => w.end((e) => (e ? j(e) : r())));
    if (n !== out.size || h.digest('hex') !== out.sha256) throw new WorkerError(`${node.id}: output ${out.name} arrived damaged`, { network: true });
    fs.renameSync(tmp, to);
  } finally {
    w.destroy();
    fs.rmSync(tmp, { force: true });
  }
}
