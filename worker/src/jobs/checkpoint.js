// Crash-safe checkpoint files: write a temp file, fsync it, rename over the target.
// A crash at any point leaves either the old or the new file complete, never a half-written one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Writes obj as JSON, or text as-is when given. */
export function writeAtomic(file, obj, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text ?? JSON.stringify(obj, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // Windows refuses the rename for a moment while a scanner or reader holds the target open
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      sleep(10 + i * 10);
    }
  }
}

/** Removes temp files left by a crash mid-write; the real checkpoints are untouched. */
export function cleanTemps(dir) {
  let n = 0;
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith('.tmp')) {
      fs.rmSync(path.join(dir, f), { force: true });
      n++;
    }
  }
  return n;
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
