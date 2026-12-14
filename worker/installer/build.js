#!/usr/bin/env node
// Builds the portable worker: the files the worker needs (found by following its imports), the official
// node.exe (pinned, checked by sha256) and Porneste.cmd, in one zip. There is no program of our own to
// install: nothing is compiled.
//   node installer/build.js [--out <folder>] [--cache <folder for the Node.js download>]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import { unzip } from '../src/gpu/zip.js';
import { REMOVE_CMD } from '../src/swarm/worker/remove.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

export const NODE = { version: 'v26.15.0', sha256: '879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53' };

/** node.exe and its LICENSE from the official zip, which is kept in cache and checked every time. */
export async function nodeFiles(cache, { fetch: get = fetch } = {}) {
  const name = `node-${NODE.version}-win-x64`;
  const file = path.join(cache, `${name}.zip`);
  const good = () => fs.existsSync(file) && sha256(fs.readFileSync(file)) === NODE.sha256;
  if (!good()) {
    const r = await get(`https://nodejs.org/dist/${NODE.version}/${name}.zip`);
    if (!r.ok) throw new Error(`nodejs.org answered ${r.status}`);
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
    if (!good()) {
      fs.rmSync(file, { force: true });
      throw new Error('the Node.js fetched does not have the expected sha256: not used');
    }
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-node-'));
  try {
    const wanted = ['node.exe', 'LICENSE'];
    unzip(file, work, { only: (n) => wanted.some((w) => n === `${name}/${w}`) });
    return Object.fromEntries(wanted.map((w) => [w, fs.readFileSync(path.join(work, name, w))]));
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** The worker's program and everything it imports, plus package.json (it says these are modules). */
export function workerFiles(base = root) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/^\s*(?:import|export)\b[^'\n]*?\bfrom\s+'(\.[^']+)'|\bimport\(\s*'(\.[^']+)'\s*\)/gm)) walk(path.resolve(path.dirname(file), m[1] ?? m[2]));
  };
  walk(path.join(base, 'bin', 'aihub-worker.js'));
  // Blender's side of the program: run by Blender, so no import leads there
  const scripts = ['gpu', 'part', 'join', 'video'].map((n) => path.join(base, 'src', 'swarm', 'worker', 'blender', `${n}.py`));
  return [...seen, ...scripts, path.join(base, 'package.json')].map((f) => path.relative(base, f).split(path.sep).join('/')).sort();
}

/** A zip of those files: names read from base, or [name, bytes]. Fixed dates, so the same sources give the same bytes. */
export function zip(files, base = root) {
  const parts = [];
  const index = [];
  let offset = 0;
  for (const entry_ of files) {
    const [name, data] = Array.isArray(entry_) ? entry_ : [entry_, fs.readFileSync(path.join(base, entry_))];
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0x21, 12); // 1980-01-01
    head.writeUInt32LE(zlib.crc32(data), 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(Buffer.byteLength(name), 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(offset, 42);
    index.push(entry, Buffer.from(name));
    parts.push(head, Buffer.from(name), packed);
    offset += head.length + Buffer.byteLength(name) + packed.length;
  }
  const dir = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

const crlf = (name) => Buffer.from(fs.readFileSync(path.join(here, name), 'utf8').replace(/\r?\n/g, '\r\n'));

/**
 * Writes worker.zip (the program alone, what an update takes) and aihub-worker-<version>.zip (what a
 * friend unpacks). publicKey "x.y" and source (an https address ending in /) switch updates on;
 * node: {'node.exe', LICENSE} from nodeFiles(). version and files: a test's own.
 */
export function build({ out = path.join(here, 'dist'), publicKey = '', source = '', version: as, files = workerFiles(), base = root, node } = {}) {
  if (!node) throw new Error('build needs node.exe: pass node: await nodeFiles(cache)');
  const version = as ?? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const app = files.map((f) => {
    const data = fs.readFileSync(path.join(base, f));
    return [f, as && f === 'src/version.js' ? Buffer.from(data.toString().replace(/VERSION = '[^']*'/, `VERSION = '${as}'`)) : data];
  });
  if (publicKey && source) app.push(['update.json', Buffer.from(JSON.stringify({ source, publicKey }, null, 2) + '\n')]);
  const update = zip(app);
  const full = zip([
    ['CITESTE.txt', crlf('CITESTE.txt')], ['Porneste.cmd', crlf('Porneste.cmd')], ['Sterge-tot.cmd', Buffer.from(REMOVE_CMD)],
    ...app.map(([n, d]) => [`app/${n}`, d]),
    ...Object.entries(node).map(([n, d]) => [`node/${n}`, d]),
  ]);
  fs.mkdirSync(out, { recursive: true });
  const name = `aihub-worker-${version}.zip`;
  fs.writeFileSync(path.join(out, 'worker.zip'), update);
  fs.writeFileSync(path.join(out, name), full);
  return { out, version, name, sha256: sha256(full) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, cache: { type: 'string' } } });
  const node = await nodeFiles(path.resolve(values.cache ?? path.join(here, 'dist', 'cache')));
  const r = build({ out: values.out, node });
  console.log(`aihub worker ${r.version}: ${path.join(r.out, r.name)}\nsha256 ${r.sha256}`);
}
