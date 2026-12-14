// A task file, checked and split into items.
//   { "kind": "comfy", "title": "Goblin sprites", "out": "out", "need": ["nvidia"], "maxAttempts": 3,
//     "comfy": { "workflow": "sprite.json", "vary": [{ "node": "3", "input": "seed", "values": [1, 2, 3] }],
//                "inputs": [{ "node": "10", "input": "image", "file": "ref.png" }] } }
//   { "kind": "step", "title": "Render", "out": "out",
//     "step": { "type": "blender-render", "args": { "frames": "1-240" }, "split": { "param": "frames", "size": 10 },
//               "inputs": [{ "file": "scene.blend", "as": "scene.blend" }] } }
// Paths are relative to the task file. Several "vary" lists go together (item k takes value k of each), so they
// must have the same length. split.sep writes each chunk as A-B (default), A..B (Blender's -f) or A,B. A step can also have "vary": { "param": "level", "values": ["a", "b"] }.
import fs from 'node:fs';
import path from 'node:path';
import { ID_RE, NAME_RE } from './common.js';

const MAX_ITEMS = 10_000;
const bad = (m) => Object.assign(new Error(m), { status: 400 });

/** Reads a task file → { kind, title, need, spec, out, maxAttempts, payloads }. */
export function loadTask(file) {
  const dir = path.dirname(path.resolve(file));
  let t;
  try {
    t = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw bad(`${file}: ${e.message}`);
  }
  return expand(t, dir);
}

export function expand(t, dir = process.cwd()) {
  if (!t || typeof t !== 'object') throw bad('a task must be an object');
  const kind = t.kind;
  const title = String(t.title ?? kind ?? '').slice(0, 200) || 'task';
  const need = Array.isArray(t.need) ? t.need.map(String) : [];
  // on: only these PCs; want: 'gpu' or 'cpu' picks the PCs with the freest card or processor first
  const on = Array.isArray(t.on) ? t.on.map(String) : [];
  const want = t.want === 'gpu' || t.want === 'cpu' ? t.want : null;
  for (const x of on) if (!ID_RE.test(x)) throw bad(`on: bad PC name ${x}`);
  const maxAttempts = Math.max(1, Math.min(10, Number(t.maxAttempts) || 3));
  const out = path.resolve(dir, t.out ?? 'swarm-out');
  const file = (f, what) => {
    if (typeof f !== 'string' || !f) throw bad(`${what}: file is required`);
    const p = path.resolve(dir, f);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw bad(`${what}: ${p} is not a file`);
    return p;
  };
  let payloads;
  if (kind === 'comfy') {
    const c = t.comfy ?? {};
    const workflow = typeof c.workflow === 'string' ? JSON.parse(fs.readFileSync(file(c.workflow, 'comfy.workflow'), 'utf8')) : c.workflow;
    if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) throw bad('comfy.workflow must be an API-format workflow (Save (API) in ComfyUI)');
    if (workflow.nodes && workflow.links) throw bad('comfy.workflow is in the editor format: export it with "Save (API)"');
    const inputs = (c.inputs ?? []).map((i, k) => {
      if (!workflow[i?.node]?.inputs) throw bad(`comfy.inputs[${k}]: the workflow has no node ${i?.node}`);
      if (typeof i.input !== 'string' || !i.input) throw bad(`comfy.inputs[${k}]: input is required`);
      return { file: file(i.file, `comfy.inputs[${k}]`), node: String(i.node), input: i.input };
    });
    const vary = c.vary ?? [];
    if (!Array.isArray(vary)) throw bad('comfy.vary must be a list');
    const n = vary.length ? vary[0].values?.length : 1;
    for (const [k, v] of vary.entries()) {
      if (!workflow[v?.node]?.inputs) throw bad(`comfy.vary[${k}]: the workflow has no node ${v?.node}`);
      if (!Array.isArray(v.values) || !v.values.length) throw bad(`comfy.vary[${k}]: values must be a non-empty list`);
      if (v.values.length !== n) throw bad('every comfy.vary list must have the same number of values');
    }
    if (n > MAX_ITEMS) throw bad(`at most ${MAX_ITEMS} items`);
    payloads = Array.from({ length: n }, (_, k) => {
      const wf = structuredClone(workflow);
      for (const v of vary) wf[v.node].inputs[v.input] = v.values[k];
      return { kind: 'comfy', workflow: wf, inputs };
    });
  } else if (kind === 'step') {
    const s = t.step ?? {};
    if (!/^[a-z][\w-]{0,40}$/i.test(String(s.type ?? ''))) throw bad('step.type is required');
    const args = s.args ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw bad('step.args must be an object');
    const inputs = (s.inputs ?? []).map((i, k) => {
      const as = i?.as ?? path.basename(String(i?.file ?? ''));
      if (!NAME_RE.test(as)) throw bad(`step.inputs[${k}]: "as" must be a plain file name`);
      return { file: file(i?.file, `step.inputs[${k}]`), as };
    });
    let list = [args];
    if (s.split) {
      const { param, size, sep = '-' } = s.split;
      if (!['-', '..', ','].includes(sep)) throw bad('step.split.sep is -, .. or ,');
      const m = /^(\d+)(?:-|\.\.)(\d+)$/.exec(String(args[param] ?? ''));
      if (!m || !(size >= 1)) throw bad('step.split needs { param, size } and args[param] like "1-240"');
      list = [];
      for (let a = Number(m[1]); a <= Number(m[2]); a += size) list.push({ ...args, [param]: `${a}${sep}${Math.min(a + size - 1, Number(m[2]))}` });
    } else if (s.vary) {
      const { param, values } = s.vary;
      if (typeof param !== 'string' || !Array.isArray(values) || !values.length) throw bad('step.vary needs { param, values: [...] }');
      list = values.map((v) => ({ ...args, [param]: v }));
    }
    if (list.length > MAX_ITEMS) throw bad(`at most ${MAX_ITEMS} items`);
    payloads = list.map((a) => ({ kind: 'step', type: s.type, args: a, inputs }));
  } else throw bad('kind must be comfy or step');
  for (const x of need) if (!ID_RE.test(x)) throw bad(`need: bad tag ${x}`);
  if (on.length || want) payloads = payloads.map((p) => ({ ...p, ...(on.length ? { on } : {}), ...(want ? { want } : {}) }));
  return { kind, title, need, spec: { ...t, out }, out, maxAttempts, payloads };
}
