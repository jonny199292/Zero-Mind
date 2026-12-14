// What the owner of a PC offers, switched on and off without editing worker.json by hand: the card
// for models (llama.cpp RPC), Blender renders, and ComfyUI. Used by `aihub-worker offer` and by
// the worker's page (page.js). A change counts after the worker restarts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../../adapters/run.js';
import { writeAtomic } from '../../jobs/checkpoint.js';
import { install, installed } from '../../llm/install.js';

export const BLENDER_STEP = 'blender-render';
export const RPR_STEP = 'aihub-render';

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

/** RadeonProRender from a kit folder (installer/rpr-kit.js): every part is a whole frame with its own seed. */
export const rprStep = (kit) => ({
  cmd: path.join(kit, 'rprframe.exe'),
  args: [path.join(kit, 'Northstar64.dll'), path.join(kit, 'kernels'), '{in:scene.rprs}', '{width}', '{height}', '{samples}', '0', '{seed}', '{out}/part.rprpart'],
  params: { width: '[1-9][0-9]{1,3}', height: '[1-9][0-9]{1,3}', samples: '[1-9][0-9]{0,4}', seed: '[1-9][0-9]{0,3}' },
  timeoutMin: 60,
});

/**
 * Renders a tiny picture with the kit, so that a PC is offered only when its card really renders. An NVIDIA
 * PC that also has AMD's compute library (its processor's Radeon graphics) is taken for an AMD one by the
 * renderer: an empty file of that name in the kit folder stops the renderer, and only it, from loading it.
 */
export async function tryKit(kit, { run = runProcess, system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') } = {}) {
  const def = rprStep(kit);
  for (const f of [def.cmd, def.args[0], def.args[1]]) if (!fs.existsSync(f)) throw new Error(`not a renderer folder: ${path.basename(f)} is missing (node installer/rpr-kit.js makes one)`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-rpr-'));
  const render = () => run({ cmd: def.cmd, args: [def.args[0], def.args[1], '-', '16', '16', '1', '0', '1', path.join(tmp, 'try.rprpart')], cwd: kit, timeoutMs: 5 * 60_000 });
  const made = [];
  try {
    let r = await render();
    const nvidia = fs.existsSync(path.join(system, 'nvcuda.dll'));
    if (r.exit !== 0 && nvidia && fs.existsSync(path.join(system, 'amdhip64_6.dll'))) {
      for (const name of ['amdhip64_6.dll', 'amdhip64_7.dll', 'amdhip64_8.dll']) {
        const f = path.join(kit, name);
        if (!fs.existsSync(f)) {
          fs.writeFileSync(f, '');
          made.push(f);
        }
      }
      r = await render();
    }
    if (r.exit !== 0) {
      for (const f of made) fs.rmSync(f, { force: true });
      throw new Error(`the renderer did not work on this PC (${r.spawnError ?? r.errors?.[0] ?? `exit ${r.exit}`})${nvidia ? '; an NVIDIA card also needs the CUDA Toolkit 13.0 (without its driver)' : ''}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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
    rpr: raw.steps?.[RPR_STEP]?.cmd ? path.dirname(raw.steps[RPR_STEP].cmd) : null,
  };
}

export async function setOffer(file, what, on, { path: folder, env = process.env, blender = findBlender, get = install, kit = tryKit } = {}) {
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
  } else if (what === 'rpr') {
    raw.steps = { ...raw.steps };
    if (on) {
      if (!folder) throw new Error('give the renderer folder (node installer/rpr-kit.js makes one)');
      await kit(path.resolve(folder));
      raw.steps[RPR_STEP] = rprStep(path.resolve(folder));
    } else delete raw.steps[RPR_STEP];
  } else if (what === 'comfy') {
    if (on) {
      const inputDir = path.join(String(folder ?? ''), 'input');
      const outputDir = path.join(String(folder ?? ''), 'output');
      if (!folder || !fs.existsSync(inputDir) || !fs.existsSync(outputDir)) throw new Error('give the ComfyUI folder, the one with "input" and "output" in it');
      raw.comfy = { url: 'http://127.0.0.1:8188', inputDir, outputDir };
    } else raw.comfy = null;
  } else throw new Error(`nothing called ${what} can be offered (gpu, blender, comfy, rpr)`);
  writeAtomic(file, raw);
  return offers(file, { env, blender });
}
