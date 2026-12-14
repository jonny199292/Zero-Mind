// What the owner of a PC offers, switched on and off without editing worker.json by hand: the card
// for models (llama.cpp RPC), Blender renders, and ComfyUI. Used by `aihub-worker offer` and by
// the worker's page (page.js). A change counts after the worker restarts.
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../../jobs/checkpoint.js';
import { install, installed } from '../../llm/install.js';

export const BLENDER_STEP = 'blender-render';

// no scripts from a file someone else made: factory settings, auto-run off. gpu.py and part.py are ours.
const SAFE = ['-b', '--factory-startup', '--disable-autoexec', '{in:scene.blend}', '--python-exit-code', '1'];
const GPU = ['-P', '{app}/src/swarm/worker/blender/gpu.py'];
const STOCK_BEFORE = ['-b', '--factory-startup', '--disable-autoexec', '{in:scene.blend}', '-o', '{out}/frame_####', '-f', '{frames}'];

export const blenderStep = (cmd) => ({
  cmd,
  args: [...SAFE, ...GPU, '-o', '{out}/frame_####', '-f', '{frames}'],
  partArgs: [...SAFE, ...GPU, '-P', '{app}/src/swarm/worker/blender/part.py', '--', '{out}', '{frames}', '{part}', '{mode}'],
  params: { frames: '[0-9]+(\\.\\.[0-9]+)?', part: '[1-9][0-9]{0,2}/[1-9][0-9]{0,2}', mode: 'samples|tiles' },
  timeoutMin: 60,
});

/** A Blender step this program wrote before (processor only, whole frames) becomes the present one. */
export function upgradeSteps(steps) {
  const def = steps?.[BLENDER_STEP];
  return def && JSON.stringify(def.args) === JSON.stringify(STOCK_BEFORE) ? { ...steps, [BLENDER_STEP]: blenderStep(def.cmd) } : steps;
}

/** The newest Blender installed in the usual place, or null. */
export function findBlender({ roots = [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Blender Foundation')], exe = 'blender.exe' } = {}) {
  const found = [];
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root);
    } catch {}
    for (const e of entries) {
      const p = path.join(root, e, exe);
      if (fs.existsSync(p)) found.push({ p, v: e });
    }
  }
  return found.sort((a, b) => b.v.localeCompare(a.v, undefined, { numeric: true }))[0]?.p ?? null;
}

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function offers(file, { env = process.env, blender = findBlender } = {}) {
  const raw = read(file);
  const comfy = raw.comfy?.inputDir ? path.dirname(path.resolve(path.dirname(file), raw.comfy.inputDir)) : null;
  return {
    gpu: !!raw.llm?.rpc, gpuInstalled: !!installed(env).rpcServer,
    blender: raw.steps?.[BLENDER_STEP]?.cmd ?? null, blenderFound: blender(),
    comfy,
  };
}

export async function setOffer(file, what, on, { path: folder, env = process.env, blender = findBlender, get = install } = {}) {
  const raw = read(file);
  if (what === 'gpu') {
    if (on && !raw.llm?.exe && !installed(env).rpcServer) await get({ env });
    raw.llm = { ...raw.llm, rpc: !!on };
  } else if (what === 'blender') {
    raw.steps = { ...raw.steps };
    if (on) {
      const exe = folder ?? blender();
      if (!exe || !fs.existsSync(exe)) throw new Error('Blender was not found on this PC: give the path of blender.exe');
      raw.steps[BLENDER_STEP] = blenderStep(path.resolve(exe));
    } else delete raw.steps[BLENDER_STEP];
  } else if (what === 'comfy') {
    if (on) {
      const inputDir = path.join(String(folder ?? ''), 'input');
      const outputDir = path.join(String(folder ?? ''), 'output');
      if (!folder || !fs.existsSync(inputDir) || !fs.existsSync(outputDir)) throw new Error('give the ComfyUI folder, the one with "input" and "output" in it');
      raw.comfy = { url: 'http://127.0.0.1:8188', inputDir, outputDir };
    } else raw.comfy = null;
  } else throw new Error(`nothing called ${what} can be offered (gpu, blender, comfy)`);
  writeAtomic(file, raw);
  return offers(file, { env, blender });
}
