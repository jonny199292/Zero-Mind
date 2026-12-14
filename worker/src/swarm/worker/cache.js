// The worker's blob cache: files named by their sha256, kept until the cache is over its size, oldest use first
// out (the idea of Nectar's upload cache). A blob is written to a temporary file, checked, then renamed, so a
// half-sent or wrong file never counts as cached.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { HttpError, SHA_RE } from '../common.js';

export class BlobCache {
  constructor(dir, maxBytes) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.pinned = new Map(); // sha -> count of items using it
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.part')) fs.rmSync(path.join(dir, f), { force: true });
  }

  file(sha) {
    if (!SHA_RE.test(sha)) throw new HttpError(400, 'bad sha256');
    return path.join(this.dir, sha);
  }

  has(sha) {
    const f = this.file(sha);
    if (!fs.existsSync(f)) return false;
    const now = new Date();
    fs.utimesSync(f, now, now); // a use counts as recent
    return true;
  }

  /** Streams a request body into the cache; refuses it when its hash is not the one named. */
  async put(sha, stream, length) {
    const f = this.file(sha);
    if (Number.isFinite(length) && length > this.maxBytes) throw new HttpError(413, 'larger than the whole cache');
    const tmp = `${f}.${crypto.randomBytes(4).toString('hex')}.part`;
    const h = crypto.createHash('sha256');
    let n = 0;
    const max = this.maxBytes;
    try {
      await pipeline(stream, async function* (src) {
        for await (const c of src) {
          n += c.length;
          if (n > max) throw new HttpError(413, 'larger than the whole cache');
          h.update(c);
          yield c;
        }
      }, fs.createWriteStream(tmp));
      if (h.digest('hex') !== sha) throw new HttpError(422, 'the data does not match its sha256');
      fs.renameSync(tmp, f);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    this.evict();
    return n;
  }

  pin(sha, d = 1) {
    const n = (this.pinned.get(sha) ?? 0) + d;
    if (n > 0) this.pinned.set(sha, n);
    else this.pinned.delete(sha);
  }

  bytes() {
    let total = 0;
    for (const f of fs.readdirSync(this.dir)) if (SHA_RE.test(f)) total += fs.statSync(path.join(this.dir, f)).size;
    return total;
  }

  /** Removes the least recently used blobs until the cache fits, never one an item is using. */
  evict() {
    const all = fs.readdirSync(this.dir).filter((f) => SHA_RE.test(f)).map((f) => {
      const st = fs.statSync(path.join(this.dir, f));
      return { sha: f, size: st.size, used: st.mtimeMs };
    }).sort((a, b) => a.used - b.used);
    let total = all.reduce((s, x) => s + x.size, 0);
    for (const x of all) {
      if (total <= this.maxBytes) break;
      if (this.pinned.has(x.sha)) continue;
      fs.rmSync(path.join(this.dir, x.sha), { force: true });
      total -= x.size;
    }
  }
}
