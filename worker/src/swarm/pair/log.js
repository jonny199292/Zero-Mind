// What happened on this worker, one JSON line each, a file per day: <dir>/log/YYYY-MM-DD.jsonl.
// It says who asked and what was done; tokens never go in.
import fs from 'node:fs';
import path from 'node:path';

const KEEP_DAYS = 30;

export function workerLog(dir, { now = Date.now } = {}) {
  const folder = path.join(dir, 'log');
  const files = () => {
    try {
      return fs.readdirSync(folder).filter((f) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(f)).sort();
    } catch {
      return [];
    }
  };
  return {
    add(type, text, { peer, login } = {}) {
      const ts = new Date(now()).toISOString();
      try {
        fs.mkdirSync(folder, { recursive: true });
        const file = path.join(folder, `${ts.slice(0, 10)}.jsonl`);
        const fresh = !fs.existsSync(file);
        fs.appendFileSync(file, `${JSON.stringify({ ts, type, ...(peer && { peer }), ...(login && { login }), text: String(text).slice(0, 500) })}\n`);
        if (fresh) for (const old of files().slice(0, -KEEP_DAYS)) fs.rmSync(path.join(folder, old), { force: true });
      } catch {} // a log that cannot be written must not stop the work
    },
    /** The latest lines, oldest first; peer: only the ones about that peer. */
    read({ limit = 200, peer } = {}) {
      const out = [];
      for (const f of files().reverse()) {
        const lines = fs.readFileSync(path.join(folder, f), 'utf8').split('\n').reverse();
        for (const line of lines) {
          if (!line) continue;
          try {
            const e = JSON.parse(line);
            if (!peer || e.peer === peer) out.push(e);
          } catch {}
          if (out.length >= limit) return out.reverse();
        }
      }
      return out.reverse();
    },
  };
}
