// Updates of the portable worker. A release is manifest.json (version, sha256 of each file) and
// manifest.sig, an ECDSA P-256 signature of it. Only what the key in this folder's update.json signed,
// and only a newer version, is taken. The new program goes into its own folder (versions/<v>), nothing
// is overwritten while it runs, and Porneste.cmd goes back to the old one if the new one does not start:
//   data/current.txt      which folder to run ("app" when there is no file)
//   data/previous.txt     the one before
//   data/unconfirmed      there until the new version has started
import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeAtomic } from '../../jobs/checkpoint.js';
import path from 'node:path';
import { unzip } from '../../gpu/zip.js';
import { VERSION } from '../../version.js';

const MAX = 50 * 1024 * 1024;

const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
};

/** Where releases are and the key that signs them, or null. data/update-source.txt overrides the place (for trying it). */
export function updateSettings(app, data) {
  let built;
  try {
    built = JSON.parse(fs.readFileSync(path.join(app, 'update.json'), 'utf8'));
  } catch {
    return null;
  }
  const source = read(path.join(data, 'update-source.txt')) || built.source;
  return source && built.publicKey ? { source, publicKey: built.publicKey } : null;
}

async function get(source, name) {
  if (!/^[a-z]+:\/\//i.test(source)) return fs.readFileSync(path.join(source, name));
  if (!source.startsWith('https://')) throw new Error('updates come over https only');
  const r = await fetch(source.replace(/\/?$/, '/') + name, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${name}: the server answered ${r.status}`);
  const parts = [];
  let size = 0;
  for await (const c of r.body) {
    size += c.length;
    if (size > MAX) throw new Error(`${name} is too large`);
    parts.push(c);
  }
  return Buffer.concat(parts);
}

const numbers = (v) => String(v).split('.').map(Number);
export function newer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** The newer release on offer, or null. Throws when what is there was not signed by our key. */
export async function check({ source, publicKey }, current = VERSION) {
  const manifest = await get(source, 'manifest.json');
  const signature = Buffer.from(String(await get(source, 'manifest.sig')).trim(), 'base64');
  const [x, y] = publicKey.split('.');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
  if (!crypto.verify('sha256', manifest, { key, dsaEncoding: 'ieee-p1363' }, signature)) throw new Error('the update does not have the expected signature: not installed');
  const m = JSON.parse(manifest);
  if (!/^\d+\.\d+\.\d+$/.test(m.version)) throw new Error('the release has no usable version number');
  if (!newer(m.version, current)) return null;
  const file = m.files?.['worker.zip'];
  if (!file) throw new Error('the release holds no worker.zip');
  return { version: m.version, sha256: file.sha256, size: file.size, source };
}

export function flushTree(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) flushTree(p);
    else {
      const fd = fs.openSync(p, 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
}

/** Fetches the release into versions/<v> and marks it as the one to start next. Returns that folder. */
export async function install(release, { root, data, app }) {
  const bytes = await get(release.source, 'worker.zip');
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sha !== release.sha256 || bytes.length !== release.size) throw new Error('the file fetched is not the one in the signed list: not used');
  const name = `versions\\${release.version}`;
  const to = path.join(root, 'versions', release.version);
  const zip = path.join(data, 'update.zip');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(zip, bytes);
  fs.rmSync(to, { recursive: true, force: true });
  unzip(zip, to);
  flushTree(to); // a power cut must not leave zeros where the new program is
  fs.rmSync(zip, { force: true });
  const before = path.relative(root, app).split(path.sep).join('\\');
  writeAtomic(path.join(data, 'previous.txt'), null, `${before}\r\n`);
  writeAtomic(path.join(data, 'unconfirmed'), null, release.version);
  writeAtomic(path.join(data, 'current.txt'), null, `${name}\r\n`);
  return to;
}

/** The running version started well: keep it, and drop the older downloaded ones. */
export function confirm({ root, data, app }) {
  if (!fs.existsSync(path.join(data, 'unconfirmed'))) return;
  fs.rmSync(path.join(data, 'unconfirmed'), { force: true });
  const keep = [path.basename(app), path.basename(read(path.join(data, 'previous.txt')) ?? '')];
  const versions = path.join(root, 'versions');
  for (const v of fs.existsSync(versions) ? fs.readdirSync(versions) : []) if (!keep.includes(v)) fs.rmSync(path.join(versions, v), { recursive: true, force: true });
}
