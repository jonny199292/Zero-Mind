// What this hub can learn about a Magnitude on this PC (read only). Its network API is inference only, and its
// local app talks a private RPC, so: /health, the model list, and the usage history it keeps in SQLite
// (~/.magnitude/serving-usage.sqlite). A friend's worker reads theirs and reports it in /health.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_URL = 'http://127.0.0.1:10100';
export const dataDir = (env = process.env) => path.join(env.USERPROFILE || env.HOME || os.homedir(), '.magnitude');

async function getJson(url, { fetchImpl = fetch, key, timeoutMs = 2000 } = {}) {
  const r = await fetchImpl(url, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(timeoutMs) });
  const body = await r.json().catch(() => null);
  return { status: r.status, body };
}

/** Per model since `since` (ms): requests, tokens, median-free averages of first token and tokens per second. */
export function usage(dir, { since = 0 } = {}) {
  const file = path.join(dir, 'serving-usage.sqlite');
  if (!fs.existsSync(file)) return [];
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare(`SELECT model, COUNT(*) AS requests, COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
        AVG(first_token_ms) AS firstMs, SUM(CASE WHEN generation_ms > 0 THEN output END) * 1000.0 / SUM(CASE WHEN output IS NOT NULL THEN generation_ms END) AS tps,
        MAX(completed_at) AS last
      FROM usage WHERE completed_at >= ? GROUP BY model ORDER BY last DESC LIMIT 100`).all(since)
      .map((r) => ({ model: String(r.model), requests: r.requests, input: r.input, output: r.output, firstMs: r.firstMs === null ? null : Math.round(r.firstMs), tps: r.tps === null ? null : Math.round(r.tps * 10) / 10, last: r.last }));
  } catch {
    return []; // another Magnitude version, or the file is busy
  } finally {
    db?.close();
  }
}

/** { up, state, version, models: [id], usage } — up: false when nothing answers on the port. */
export async function summary({ url = DEFAULT_URL, dir = dataDir(), key, fetchImpl, now = Date.now } = {}) {
  const base = url.replace(/\/+$/, '');
  const out = { up: false, state: null, version: null, models: [], usage: usage(dir, { since: now() - 7 * 86_400_000 }) };
  try {
    const h = await getJson(`${base}/health`, { fetchImpl });
    if (h.body?.service !== 'magnitude-acn') return out;
    out.up = h.status === 200;
    out.version = h.body.version ?? null;
    out.state = h.body.state?._tag ?? null;
    const m = await getJson(`${base}/inference/v1/models`, { fetchImpl, key });
    out.models = (m.body?.data ?? []).map((x) => String(x.id)).filter(Boolean).slice(0, 200);
  } catch {}
  return out;
}
