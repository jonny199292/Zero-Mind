#!/usr/bin/env node
// Builds AihubWorker.exe: packs the files the worker needs (found by following its imports), compiles
// the C# program with them inside, and writes install.ps1 with the exe's sha256.
//   node installer/build.js [--out <folder>] [--url <where the exe will be downloaded from>]
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);

/** The worker's program and everything it imports, plus package.json (it says these are modules). */
export function workerFiles(base = root) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/^\s*(?:import|export)\b[^'\n]*?\bfrom\s+'(\.[^']+)'|\bimport\(\s*'(\.[^']+)'\s*\)/gm)) walk(path.resolve(path.dirname(file), m[1] ?? m[2]));
  };
  walk(path.join(base, 'bin', 'aihub-worker.js'));
  return [...seen, path.join(base, 'package.json')].map((f) => path.relative(base, f).split(path.sep).join('/')).sort();
}

/** A zip of those files. Fixed dates, so the same sources give the same bytes. */
export function zip(files, base = root) {
  const parts = [];
  const index = [];
  let offset = 0;
  for (const name of files) {
    const data = fs.readFileSync(path.join(base, name));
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

/** publicKey "x.y" and source (an https address ending in /) switch updates on; files: a test's own payload. */
export function build({ out = path.join(here, 'dist'), url = '', publicKey = '', source = '', version: as, files = workerFiles(), base = root } = {}) {
  const version = as ?? JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-build-'));
  try {
    const payload = path.join(work, 'payload.zip');
    fs.writeFileSync(payload, zip(files, base));
    const extra = [];
    for (const [name, text] of [['UpdatePub', publicKey], ['UpdateUrl', source]]) {
      if (!text) continue;
      fs.writeFileSync(path.join(work, name), text);
      extra.push(`-p:${name}=${path.join(work, name)}`);
    }
    const dotnet = process.platform === 'win32' && fs.existsSync('C:\\Program Files\\dotnet\\dotnet.exe') ? 'C:\\Program Files\\dotnet\\dotnet.exe' : 'dotnet';
    const r = spawnSync(dotnet, ['build', path.join(here, 'AihubWorker.csproj'), '-c', 'Release', '-nologo', '-o', path.join(work, 'out'),
      `-p:Payload=${payload}`, `-p:Version=${version}`, `-p:BaseIntermediateOutputPath=${path.join(work, 'obj')}${path.sep}`, `-p:PathMap=${here}=/installer`, ...extra],
    { encoding: 'utf8', env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' } });
    if (r.error || r.status !== 0) throw new Error(`dotnet build failed:\n${r.error?.message ?? r.stdout.slice(-4000)}`);
    fs.mkdirSync(out, { recursive: true });
    const exe = path.join(out, 'AihubWorker.exe');
    fs.copyFileSync(path.join(work, 'out', 'AihubWorker.exe'), exe);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex');
    const script = fs.readFileSync(path.join(here, 'install.ps1'), 'utf8').replace('__SHA256__', sha256).replace('__URL__', url);
    fs.writeFileSync(path.join(out, 'install.ps1'), script);
    return { exe, sha256, version, warnings: (/(\d+) Warning\(s\)/.exec(r.stdout) ?? [])[1] ?? '0' };
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, url: { type: 'string' } } });
  const r = build(values);
  console.log(`AihubWorker ${r.version}: ${r.exe}\nsha256 ${r.sha256} (${r.warnings} warnings)`);
}
