// A small zip reader (stored and deflate) for the pinned Lupine archives: GNU tar cannot read zip, and the hub has no
// dependencies. Names that would leave the target folder are refused.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/** only: (name) => boolean, to take some of the entries. */
export function unzip(file, to, { only } = {}) {
  const b = fs.readFileSync(file);
  let e = b.length - 22;
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error(`${path.basename(file)}: not a zip file`);
  const count = b.readUInt16LE(e + 10);
  let p = b.readUInt32LE(e + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error(`${path.basename(file)}: zip64 is not supported`);
  const out = [];
  const root = path.resolve(to);
  for (let k = 0; k < count; k++) {
    if (b.readUInt32LE(p) !== 0x02014b50) throw new Error(`${path.basename(file)}: damaged directory`);
    const method = b.readUInt16LE(p + 10);
    const packed = b.readUInt32LE(p + 20);
    const nameLen = b.readUInt16LE(p + 28);
    const next = p + 46 + nameLen + b.readUInt16LE(p + 30) + b.readUInt16LE(p + 32);
    const mode = b.readUInt32LE(p + 38) >>> 16;
    const local = b.readUInt32LE(p + 42);
    const name = b.toString('utf8', p + 46, p + 46 + nameLen);
    p = next;
    const target = path.resolve(root, name);
    if (/(^|[\\/])\.\.([\\/]|$)/.test(name) || path.isAbsolute(name) || !target.startsWith(root + path.sep)) throw new Error(`${path.basename(file)}: unsafe name ${name}`);
    if (name.endsWith('/') || (only && !only(name))) continue;
    if (method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method} is not supported`);
    const data = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(data, data + packed);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, method === 8 ? zlib.inflateRawSync(raw) : raw);
    if (process.platform !== 'win32' && mode & 0o111) fs.chmodSync(target, 0o755);
    out.push(name);
  }
  return out;
}
