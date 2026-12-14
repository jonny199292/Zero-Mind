// How busy this PC's graphics card is and how much of its memory is used, without any library:
// nvidia-smi where there is an NVIDIA driver, else Windows' GPU performance counters (any brand) or
// Linux's amdgpu files. Read only when a page asks: a sample starts a program.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const exec = (cmd, args, timeout = 15_000) => new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (e, out) => resolve(e ? null : out)));

/** `nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu --format=csv,noheader,nounits` */
export function parseSmiLoad(text) {
  return [...String(text).matchAll(/^(.+?), *(\d+), *(\d+), *(\d+|\[N\/A\]) *\r?$/gm)].map((m) => ({ name: m[1], totalMb: Number(m[2]), usedMb: Number(m[3]), utilPct: num(m[4]) }));
}

// WMI's class names are the same in every language of Windows (typeperf's counter names are not)
export const WIN_PARTS = [
  "$ErrorActionPreference='SilentlyContinue'",
  '$m=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Select-Object Name,DedicatedUsage)',
  '$e=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object { $_.UtilizationPercentage -gt 0 } | Select-Object Name,UtilizationPercentage)',
  // from the cards that are there to their driver keys: a card taken out leaves its key behind
  "$c=@(Get-CimInstance Win32_VideoController | ForEach-Object { $k=(Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\'+$_.PNPDeviceID)).Driver; if ($k) { Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\'+$k) } } | Where-Object { $_.'HardwareInformation.qwMemorySize' } | ForEach-Object { @{ name=$_.DriverDesc; bytes=$_.'HardwareInformation.qwMemorySize' } })",
];
export const WIN_QUERY = [...WIN_PARTS, '@{mem=$m;eng=$e;cards=$c} | ConvertTo-Json -Compress -Depth 3'].join('; ');

/**
 * The counters are per adapter id (luid) and carry no card name, so this reports one card: the one with the most
 * memory, with the figures of the adapter using the most of its own memory. A second card is not shown apart.
 */
export function parseWinLoad(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);
  const card = list(j.cards).sort((a, b) => b.bytes - a.bytes)[0];
  const mem = list(j.mem).sort((a, b) => b.DedicatedUsage - a.DedicatedUsage)[0];
  if (!card || !mem) return [];
  const luid = /luid_0x[0-9a-f]+_0x[0-9a-f]+/i.exec(mem.Name)?.[0];
  const engines = new Map(); // engine type -> percent, summed over processes
  for (const e of list(j.eng)) {
    const type = /engtype_(.*)$/i.exec(e.Name)?.[1];
    if (luid && type !== undefined && e.Name.includes(luid)) engines.set(type, (engines.get(type) ?? 0) + Number(e.UtilizationPercentage));
  }
  return [{ name: card.name, totalMb: Math.round(card.bytes / 1048576), usedMb: Math.round(mem.DedicatedUsage / 1048576), utilPct: Math.min(100, Math.round(Math.max(0, ...engines.values()))) }];
}

/** Linux, amdgpu: /sys/class/drm/card*\/device */
export function readSysfs(root = '/sys/class/drm') {
  const out = [];
  let cards = [];
  try {
    cards = fs.readdirSync(root).filter((n) => /^card\d+$/.test(n));
  } catch {}
  for (const c of cards) {
    const read = (f) => {
      try {
        return fs.readFileSync(path.join(root, c, 'device', f), 'utf8').trim();
      } catch {
        return null;
      }
    };
    const total = num(read('mem_info_vram_total'));
    if (total === null) continue;
    out.push({ name: read('product_name') || c, totalMb: Math.round(total / 1048576), usedMb: Math.round(num(read('mem_info_vram_used')) / 1048576), utilPct: num(read('gpu_busy_percent')) });
  }
  return out;
}

export async function sampleGpus({ platform = process.platform, run = exec } = {}) {
  const smi = await run('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'], 5000);
  const nv = smi ? parseSmiLoad(smi) : [];
  if (nv.length) return nv;
  if (platform === 'win32') return parseWinLoad(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY]));
  return readSysfs();
}

/** A sample at most every `maxAgeMs`; callers never wait more than the first time. */
export function gpuSampler({ maxAgeMs = 4000, sample = sampleGpus, now = Date.now } = {}) {
  let last = null;
  let at = 0;
  let running = null;
  return async () => {
    if (!running && now() - at >= maxAgeMs) {
      running = sample().catch(() => []).then((r) => {
        last = r;
        at = now();
        running = null;
        return r;
      });
    }
    return last ?? running;
  };
}
