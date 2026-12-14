// Time-sortable ids (ULID layout: 48-bit ms time + 80-bit random, Crockford base32).
// Monotonic: within one millisecond (or if the clock steps back) the random part counts up,
// so ids always sort in creation order.
import crypto from 'node:crypto';

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const MAX80 = (1n << 80n) - 1n;
let lastT = -1;
let lastR = 0n;

function enc(n, len) {
  let s = '';
  for (let i = 0; i < len; i++) {
    s = B32[Number(n & 31n)] + s;
    n >>= 5n;
  }
  return s;
}

export function ulid(now = Date.now()) {
  if (now <= lastT) {
    now = lastT;
    lastR = lastR >= MAX80 ? 0n : lastR + 1n;
  } else {
    // top bit clear leaves room to count up within the same ms
    lastR = BigInt('0x' + crypto.randomBytes(10).toString('hex')) >> 1n;
    lastT = now;
  }
  return enc(BigInt(now), 10) + enc(lastR, 16);
}

export const newId = (prefix) => (prefix ? `${prefix}_${ulid()}` : ulid());

/** Stable JSON (sorted keys) for hashing inputs. */
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

export const hashOf = (v) => 'sha256:' + crypto.createHash('sha256').update(stableStringify(v)).digest('hex');
