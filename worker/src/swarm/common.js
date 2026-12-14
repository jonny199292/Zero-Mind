// Shared by the swarm dispatcher and its workers: address checks, tokens, hashes, safe names, small HTTP helpers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from '../jobs/checkpoint.js';

export const WORKER_PORT = 7790;
export const SHA_RE = /^[0-9a-f]{64}$/;
export const ID_RE = /^[\w-]{1,80}$/;
export const NAME_RE = /^[\w][\w.-]{0,99}$/; // one file name: no folders, no leading dot

/** Whether an IPv4 address is in Tailscale's range, 100.64.0.0/10. */
export function isTailnet(host) {
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host ?? ''));
  return !!m && Number(m[1]) >= 64 && Number(m[1]) <= 127 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}
/** A home network address (RFC 1918). Used only where "lan" was switched on by hand: the link is not encrypted there. */
export function isPrivate(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host ?? ''));
  if (!m || m.slice(1).some((n) => Number(n) > 255)) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
export const isLocal = (host) => host === '127.0.0.1' || host === 'localhost' || host === '::1';

/** This computer's Tailscale address, or null. */
export function tailnetAddress(ifaces = os.networkInterfaces()) {
  for (const list of Object.values(ifaces)) for (const a of list ?? []) if (a.family === 'IPv4' && isTailnet(a.address)) return a.address;
  return null;
}

export function sameToken(given, token) {
  const a = Buffer.from(String(given ?? ''));
  const b = Buffer.from(String(token));
  return a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
}
export const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;

/** The token in a file, or null when there is none. */
export function readToken(file) {
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    return t.length >= 32 ? t : null;
  } catch {
    return null;
  }
}

/** A token file: read it, or make one (random, private). */
export function tokenFrom(file, { create = true } = {}) {
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch (e) {
    if (e.code !== 'ENOENT' || !create) throw e;
  }
  if (!create) throw new Error(`no token in ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t = crypto.randomBytes(32).toString('hex');
  writeAtomic(file, null, t + '\n');
  return t;
}

/** sha256 of a file, streamed. */
export function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/** A path inside root, or null when the name would leave it. */
export function inside(root, rel) {
  const r = path.resolve(root);
  const p = path.resolve(r, rel);
  return p === r || !p.startsWith(r + path.sep) ? null : p;
}

/** Every file under dir, as relative paths with '/'. */
export function listFiles(dir, base = dir) {
  const out = [];
  for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

export function sendJson(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

export function readJson(req, max = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n <= max) parts.push(c);
    });
    req.on('end', () => {
      if (n > max) return reject(new HttpError(413, 'body too large'));
      try {
        resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {});
      } catch {
        reject(new HttpError(400, 'body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}
