// The worker's side of pairing ("aihub pair" 1): requests that wait for the owner of this PC, and
// the peers they accepted. A peer gets a token of its own, of which only the hash is kept here, and
// can be removed at any time. Kept in <dir>/peers.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../../jobs/checkpoint.js';

export const PROTO = 1;
export const PAIR = { pending: 3, ttlMs: 10 * 60_000, blockMs: 3600_000 };
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
/** The six digits both sides show: made from the request's secret, so it names that request only. */
export const codeOf = (secret) => String(parseInt(sha(secret).slice(0, 8), 16) % 1_000_000).padStart(6, '0');
const clean = (s) => String(s ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40);

export class PairError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Peers {
  constructor({ dir, log, now = Date.now }) {
    this.file = path.join(dir, 'peers.json');
    this.log = log;
    this.now = now;
    this.requests = new Map(); // id → {secretHash, code, name, login, device, ip, at, state, token?}
    this.blocked = new Map(); // login → until
    // what waits for the owner outlives a restart of the worker (a changed offer, an update, a reboot)
    this.waitingFile = path.join(dir, 'requests.json');
    try {
      const kept = JSON.parse(fs.readFileSync(this.waitingFile, 'utf8'));
      this.requests = new Map(kept.requests);
      this.blocked = new Map(kept.blocked);
    } catch {}
  }

  // accepted ones are left out: their token is never written anywhere
  #keep() {
    writeAtomic(this.waitingFile, { requests: [...this.requests].filter(([, r]) => r.state !== 'accepted'), blocked: [...this.blocked] });
  }

  // read every time: `aihub-worker revoke` may have changed it
  #read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return [];
    }
  }

  #write(list) {
    writeAtomic(this.file, list);
  }

  #sweep() {
    for (const [id, r] of this.requests) if (this.now() - r.at > PAIR.ttlMs) this.requests.delete(id);
  }

  /** A request from another PC. who: {login, device} as Tailscale knows the sender, not as it says. */
  request({ secret, name }, { who, ip }) {
    if (!/^[0-9a-f]{64}$/.test(String(secret ?? ''))) throw new PairError(400, 'a request carries a 64 hex character secret');
    this.#sweep();
    if ((this.blocked.get(who.login) ?? 0) > this.now()) throw new PairError(403, 'this PC refused you: try again in an hour');
    // a new request from the same address replaces the one before
    for (const [id, r] of this.requests) if (r.ip === ip && r.state === 'pending') this.requests.delete(id);
    if ([...this.requests.values()].filter((r) => r.state === 'pending').length >= PAIR.pending) throw new PairError(429, 'too many requests are already waiting on that PC');
    const id = crypto.randomBytes(6).toString('hex');
    const r = { secretHash: sha(secret), code: codeOf(secret), name: clean(name) || clean(who.device) || 'a PC', login: who.login, device: who.device, ip, at: this.now(), state: 'pending' };
    this.requests.set(id, r);
    this.#keep();
    this.log.add('request', `${r.name} (${r.login}) asks to pair, code ${r.code}`, { login: r.login });
    return { id, code: r.code };
  }

  /** What became of a request, for whoever holds its secret. The token is given out once. */
  status(id, secret) {
    this.#sweep();
    const r = this.requests.get(String(id ?? ''));
    if (!r || r.secretHash !== sha(secret)) return { state: 'expired' };
    if (r.state !== 'accepted') return { state: r.state };
    const { token } = r;
    this.requests.delete(id);
    return { state: 'accepted', token };
  }

  /** Requests waiting for the owner. */
  waiting() {
    this.#sweep();
    return [...this.requests].filter(([, r]) => r.state === 'pending').map(([id, r]) => ({ id, code: r.code, name: r.name, login: r.login, device: r.device, ip: r.ip, at: new Date(r.at).toISOString() }));
  }

  #pending(id) {
    this.#sweep();
    const r = this.requests.get(String(id ?? ''));
    if (!r || r.state !== 'pending') throw new PairError(404, 'no such request (it may have expired)');
    return r;
  }

  accept(id) {
    const r = this.#pending(id);
    const list = this.#read();
    const token = crypto.randomBytes(32).toString('hex');
    // the same account from the same device pairs again: its old token goes
    const old = list.find((p) => p.login === r.login && p.name === r.name);
    const peer = { id: old?.id ?? crypto.randomBytes(4).toString('hex'), name: r.name, login: r.login, ip: r.ip, tokenHash: sha(token), paired: new Date(this.now()).toISOString() };
    this.#write([...list.filter((p) => p.id !== peer.id), peer]);
    Object.assign(r, { state: 'accepted', token, at: this.now() });
    this.#keep();
    this.log.add('paired', `${peer.name} (${peer.login}) accepted`, { peer: peer.id, login: peer.login });
    return { id: peer.id, name: peer.name, login: peer.login };
  }

  refuse(id) {
    const r = this.#pending(id);
    r.state = 'refused';
    this.blocked.set(r.login, this.now() + PAIR.blockMs);
    this.#keep();
    this.log.add('refused', `${r.name} (${r.login}) refused`, { login: r.login });
    return { refused: true };
  }

  /** The paired PCs, without anything secret. */
  list() {
    return this.#read().map(({ tokenHash, nextHash, ...p }) => p);
  }

  revoke(id) {
    const list = this.#read();
    const peer = list.find((p) => p.id === id || p.name === id);
    if (!peer) throw new PairError(404, 'no such peer');
    this.#write(list.filter((p) => p !== peer));
    this.log.add('revoked', `${peer.name} (${peer.login}) removed`, { peer: peer.id, login: peer.login });
    return { revoked: peer.id };
  }

  /** The peer a token belongs to, or null. A token sent ahead (rotation) takes over on first use. */
  who(token) {
    if (!token) return null;
    const h = sha(token);
    const list = this.#read();
    const peer = list.find((p) => p.tokenHash === h || p.nextHash === h);
    if (!peer) return null;
    if (peer.nextHash === h) {
      peer.tokenHash = h;
      delete peer.nextHash;
      this.#write(list);
      this.log.add('token', 'the access token was changed', { peer: peer.id });
    }
    return { id: peer.id, name: peer.name, login: peer.login };
  }

  /** The name a peer goes by in cluster ledgers: the first one it gives stays, and no two peers share one. */
  bind(id, uid) {
    const list = this.#read();
    const peer = list.find((p) => p.id === id);
    if (!peer) return null;
    if (peer.uid) return peer.uid;
    if (!/^[\w-]{8,80}$/.test(String(uid ?? '')) || list.some((p) => p.uid === uid)) return null;
    peer.uid = uid;
    this.#write(list);
    return uid;
  }

  next(id, token) {
    const list = this.#read();
    const peer = list.find((p) => p.id === id);
    if (peer) peer.nextHash = sha(token);
    this.#write(list);
  }
}
