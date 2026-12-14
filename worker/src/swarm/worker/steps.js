// Step types: what a worker may run, defined only in its own worker.json. The dispatcher sends a type name and
// arguments; each argument must match its pattern, and {in:name} / {out} expand only inside the item's folder.
//   "blender-render": { "cmd": "...blender.exe", "args": ["-b", "{in:scene.blend}", "-o", "{out}/f_####", "-f", "{frames}"],
//                       "params": { "frames": "^[0-9]+(-[0-9]+)?$" }, "timeoutMin": 60 }
// {app} is the folder of this program (it moves with an update). "partArgs" is the command line used instead
// of "args" when the item carries "part" (a piece of one frame).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, NAME_RE } from '../common.js';

const TOKEN = /\{(in:[^}]+|out|[A-Za-z_]\w{0,40})\}/g;
export const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Checks a step type's definition once, at start. Returns a list of problems. */
export function stepProblems(name, def) {
  const bad = [];
  if (!/^[a-z][\w-]{0,40}$/i.test(name)) bad.push(`step name ${name}`);
  if (!def || typeof def.cmd !== 'string' || !def.cmd) bad.push(`${name}: cmd`);
  if (!Array.isArray(def?.args) || def.args.some((a) => typeof a !== 'string')) bad.push(`${name}: args must be strings`);
  if (def?.partArgs !== undefined && (!Array.isArray(def.partArgs) || def.partArgs.some((a) => typeof a !== 'string'))) bad.push(`${name}: partArgs must be strings`);
  for (const a of [...(def?.args ?? []), ...(Array.isArray(def?.partArgs) ? def.partArgs : [])]) {
    for (const [, t] of String(a).matchAll(TOKEN)) {
      if (t === 'out' || t === 'app' || t.startsWith('in:')) continue;
      if (typeof def.params?.[t] !== 'string') bad.push(`${name}: {${t}} has no pattern in params`);
    }
  }
  for (const [k, re] of Object.entries(def?.params ?? {})) {
    try {
      new RegExp(re);
    } catch {
      bad.push(`${name}: params.${k} is not a valid pattern`);
    }
  }
  return bad;
}

/**
 * The command line for one item: { cmd, args, timeoutMs }. Throws HttpError 400 for anything not allowed.
 * inputs: Map of name → path in the item's in/ folder; out: the item's out/ folder.
 */
export function buildStep(steps, type, args = {}, inputs = new Map(), out) {
  const def = Object.hasOwn(steps ?? {}, type) ? steps[type] : null;
  if (!def) throw new HttpError(400, `this worker has no step type ${type}`, { retryable: true });
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new HttpError(400, 'args must be an object');
  for (const [k, v] of Object.entries(args)) {
    const re = def.params?.[k];
    if (typeof re !== 'string') throw new HttpError(400, `${type} takes no argument ${k}`);
    if (typeof v !== 'string' && typeof v !== 'number') throw new HttpError(400, `${k} must be a string or number`);
    if (!new RegExp(`^(?:${re})$`).test(String(v))) throw new HttpError(400, `${k} does not match ${re}`); // the whole value must match
  }
  const expand = (a) => a.replace(TOKEN, (_, t) => {
    if (t === 'out') return out;
    if (t === 'app') return APP;
    if (t.startsWith('in:')) {
      const n = t.slice(3);
      if (!NAME_RE.test(n) || !inputs.has(n)) throw new HttpError(400, `${type} needs the input ${n}`);
      return inputs.get(n);
    }
    if (args[t] === undefined) throw new HttpError(400, `${type} needs the argument ${t}`);
    return String(args[t]);
  });
  return { cmd: def.cmd, args: (args.part !== undefined && def.partArgs ? def.partArgs : def.args).map(expand), timeoutMs: Math.max(1, Number(def.timeoutMin) || 60) * 60_000 };
}
