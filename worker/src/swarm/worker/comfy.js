// The worker's side of ComfyUI, which listens on 127.0.0.1 only (it has no login). One item: copy its inputs
// into ComfyUI's input folder, queue the workflow, wait for its history entry, save the outputs into the item's
// out/ folder, and remember which files ComfyUI wrote so they can be deleted once the dispatcher has them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, inside, isLocal } from '../common.js';

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => (clearTimeout(t), reject(new HttpError(499, 'stopped'))), { once: true });
});

export class Comfy {
  constructor(cfg) {
    const u = new URL(cfg.url ?? 'http://127.0.0.1:8188');
    if (!isLocal(u.hostname)) throw new Error('comfy.url must be on 127.0.0.1: ComfyUI has no login, so it must not listen on the network');
    this.url = u.origin;
    this.inputDir = cfg.inputDir ? path.resolve(cfg.inputDir) : null;
    this.outputDir = cfg.outputDir ? path.resolve(cfg.outputDir) : null;
    this.info = null; // { at, hash, data }
  }

  async get(p, { timeoutMs = 5000 } = {}) {
    const r = await fetch(this.url + p, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new HttpError(502, `ComfyUI answered ${r.status} to ${p}`, { retryable: true });
    return r;
  }

  /** { up, gpu, vramFreeMb } from /system_stats, or { up: false }. */
  async stats() {
    try {
      const j = await (await this.get('/system_stats', { timeoutMs: 1500 })).json();
      const d = j.devices?.[0];
      return { up: true, gpu: d?.name ?? null, vramFreeMb: d?.vram_free ? Math.round(d.vram_free / 1048576) : null };
    } catch {
      return { up: false };
    }
  }

  /** /object_info, cached for a minute: which node classes and model files this ComfyUI has. */
  async objectInfo() {
    if (this.info && Date.now() - this.info.at < 60_000) return this.info;
    const text = await (await this.get('/object_info', { timeoutMs: 15_000 })).text();
    this.info = { at: Date.now(), hash: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16), data: JSON.parse(text) };
    return this.info;
  }

  async free() {
    try {
      await fetch(`${this.url}/free`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(5000) });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Runs one workflow. inputs: [{ file (cached blob path), sha256, ext, node, input }].
   * Returns { outputs: [names in outDir], written: [paths ComfyUI wrote], copied: [input copies] }.
   */
  async run({ id, workflow, inputs = [], outDir, signal, timeoutMs = 60 * 60_000 }) {
    if (!workflow || typeof workflow !== 'object') throw new HttpError(400, 'workflow must be an object (API format)');
    const wf = structuredClone(workflow);
    const copied = [];
    for (const i of inputs) {
      if (!this.inputDir) throw new HttpError(400, 'this worker has no comfy.inputDir for input files');
      if (!wf[i.node]?.inputs) throw new HttpError(400, `the workflow has no node ${i.node}`);
      const name = `aihub_${i.sha256.slice(0, 16)}${i.ext ?? ''}`;
      const to = path.join(this.inputDir, name);
      if (!fs.existsSync(to)) {
        fs.copyFileSync(i.file, to);
        copied.push(to);
      }
      wf[i.node].inputs[i.input] = name;
    }
    let r;
    try {
      r = await fetch(`${this.url}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: wf, client_id: id }), signal });
    } catch (e) {
      if (signal?.aborted) throw new HttpError(499, 'stopped');
      throw new HttpError(503, `ComfyUI is not running (${e.cause?.code ?? e.message})`, { retryable: true });
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.prompt_id) {
      const nodeErrors = Object.entries(j.node_errors ?? {}).map(([n, e]) => `${n}: ${(e.errors ?? []).map((x) => x.details || x.message).join('; ')}`).join(' | ');
      throw new HttpError(400, `ComfyUI refused the workflow: ${j.error?.message ?? r.status}${nodeErrors ? ` (${nodeErrors})` : ''}`);
    }
    const pid = j.prompt_id;
    const onAbort = () => fetch(`${this.url}/interrupt`, { method: 'POST' }).catch(() => {});
    signal?.addEventListener('abort', onAbort, { once: true });
    const until = Date.now() + timeoutMs;
    let entry = null;
    try {
      while (!entry) {
        if (Date.now() > until) throw new HttpError(504, 'ComfyUI took too long', { retryable: true });
        await sleep(700, signal);
        const h = await (await this.get(`/history/${encodeURIComponent(pid)}`)).json();
        if (h[pid]?.status?.completed || h[pid]?.status?.status_str === 'error') entry = h[pid];
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (entry.status?.status_str === 'error') {
      const err = (entry.status.messages ?? []).find(([k]) => k === 'execution_error')?.[1];
      throw new HttpError(500, `ComfyUI failed${err ? ` in node ${err.node_id} (${err.node_type}): ${err.exception_message}` : ''}`.trim());
    }
    const outputs = [];
    const written = [];
    fs.mkdirSync(outDir, { recursive: true });
    for (const [node, out] of Object.entries(entry.outputs ?? {})) {
      for (const list of Object.values(out)) {
        if (!Array.isArray(list)) continue;
        for (const f of list) {
          if (!f?.filename || (f.type !== 'output' && f.type !== 'temp')) continue;
          const q = new URLSearchParams({ filename: f.filename, subfolder: f.subfolder ?? '', type: f.type });
          const data = Buffer.from(await (await this.get(`/view?${q}`, { timeoutMs: 120_000 })).arrayBuffer());
          const name = `${node}_${path.basename(f.filename)}`.replace(/[^\w.-]/g, '_');
          fs.writeFileSync(path.join(outDir, name), data);
          outputs.push(name);
          const src = f.type === 'output' && this.outputDir ? inside(this.outputDir, path.join(f.subfolder ?? '', f.filename)) : null;
          if (src) written.push(src);
        }
      }
    }
    return { outputs, written, copied };
  }
}

/**
 * Which node classes or model files a workflow needs that a ComfyUI does not have (from its /object_info).
 * Empty: this node can run it. Inputs the dispatcher replaces with uploaded files are skipped.
 */
export function missingFor(workflow, info, skip = new Set()) {
  const missing = [];
  for (const [id, node] of Object.entries(workflow ?? {})) {
    const def = info?.[node?.class_type];
    if (!def) {
      missing.push(`node type ${node?.class_type}`);
      continue;
    }
    const specs = { ...(def.input?.required ?? {}), ...(def.input?.optional ?? {}) };
    for (const [k, v] of Object.entries(node.inputs ?? {})) {
      if (typeof v !== 'string' || skip.has(`${id}.${k}`)) continue;
      const choices = Array.isArray(specs[k]?.[0]) ? specs[k][0] : specs[k]?.[0] === 'COMBO' ? specs[k]?.[1]?.options : null;
      if (Array.isArray(choices) && choices.length && !choices.includes(v)) missing.push(`${node.class_type}.${k} = ${v}`);
    }
  }
  return missing;
}
