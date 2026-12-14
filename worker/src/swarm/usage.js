// How busy this PC is: processor, memory, disk (space and speed), network and every graphics card.
// Only what the system itself reports: Node's `os` and `statfs`, Windows' performance classes (their
// names are the same in every language), Linux's /proc. Nothing is installed or injected anywhere.
// Read only while somebody asks: on Windows a sample starts one PowerShell.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { gpuSampler, parseSmiLoad, parseWinLoad, readSysfs, WIN_PARTS } from '../gpu/stats.js';

const exec = (cmd, args, timeout) => new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (e, out) => resolve(e ? null : out)));

const WIN_USAGE = [
  ...WIN_PARTS,
  "$d=Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter \"Name='_Total'\" | Select-Object DiskReadBytesPersec,DiskWriteBytesPersec",
  '$n=@(Get-CimInstance Win32_PerfFormattedData_Tcpip_NetworkInterface | Select-Object Name,BytesReceivedPersec,BytesSentPersec)',
  '@{mem=$m;eng=$e;cards=$c;disk=$d;net=$n} | ConvertTo-Json -Compress -Depth 3',
].join('; ');

const TAILNET = /tailscale|wintun/i;
const NOT_A_WIRE = /loopback|isatap|teredo|6to4|virtual|vmware|hyper-v|vethernet|bluetooth|wi-fi direct|^lo$|^(veth|docker|br-|virbr)/i;
const list = (x) => (Array.isArray(x) ? x : x ? [x] : []);
const kb = (bytes) => Math.round(bytes / 1024);

/** Adapters ({name, down, up} in bytes a second) as the two figures shown: the network and, inside it, Tailscale. */
function traffic(adapters) {
  const sum = (of, key) => kb(of.reduce((s, a) => s + a[key], 0));
  const tail = adapters.filter((a) => TAILNET.test(a.name));
  const wire = adapters.filter((a) => !TAILNET.test(a.name) && !NOT_A_WIRE.test(a.name));
  return { downKBs: sum(wire, 'down'), upKBs: sum(wire, 'up'), tailDownKBs: sum(tail, 'down'), tailUpKBs: sum(tail, 'up') };
}

/** What the Windows query printed: { gpus, io, net, known: every card's name and memory }. */
export function parseWinUsage(text) {
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {}
  // nothing printed parses to null
  if (!j) return { gpus: [], known: [], io: null, net: null };
  return {
    gpus: parseWinLoad(text),
    known: list(j.cards).map((c) => ({ name: c.name, totalMb: Math.round(c.bytes / 1048576), usedMb: null, utilPct: null })),
    io: j.disk ? { readKBs: kb(Number(j.disk.DiskReadBytesPersec)), writeKBs: kb(Number(j.disk.DiskWriteBytesPersec)) } : null,
    net: j.net ? traffic(list(j.net).map((a) => ({ name: a.Name, down: Number(a.BytesReceivedPersec), up: Number(a.BytesSentPersec) }))) : null,
  };
}

/** The cards with their load first, then the others the system knows of (their load is not read). */
export function allCards(loaded, known) {
  const left = [...known];
  for (const c of loaded) {
    const i = left.findIndex((k) => k.name === c.name);
    if (i >= 0) left.splice(i, 1);
  }
  return [...loaded, ...left];
}

/** Bytes so far, per whole disk and per adapter, from Linux's /proc. */
export function parseProc(diskstats, netdev) {
  const disks = String(diskstats).split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(f[2] ?? ''));
  const adapters = [...String(netdev).matchAll(/^\s*([^\s:]+):\s*(\d+)(?:\s+\d+){7}\s+(\d+)/gm)].map((m) => ({ name: m[1], down: Number(m[2]), up: Number(m[3]) }));
  return { read: disks.reduce((s, f) => s + Number(f[5]) * 512, 0), write: disks.reduce((s, f) => s + Number(f[9]) * 512, 0), adapters };
}

/** A function that reads this PC; figures that are a speed or a share are null the first time. */
export function reader({ dir = os.tmpdir(), platform = process.platform, run = exec, now = Date.now, read = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  let cpuAt = null;
  let procAt = null;
  const cpu = () => {
    const t = os.cpus().reduce((s, c) => ({ total: s.total + Object.values(c.times).reduce((a, b) => a + b, 0), idle: s.idle + c.times.idle }), { total: 0, idle: 0 });
    const d = cpuAt && { total: t.total - cpuAt.total, idle: t.idle - cpuAt.idle };
    cpuAt = t;
    return { cores: os.availableParallelism(), busyPct: d && d.total > 0 ? Math.round(100 * (1 - d.idle / d.total)) : null };
  };
  const space = () => {
    try {
      const s = fs.statfsSync(dir);
      return { totalMb: Math.round((s.blocks * s.bsize) / 1048576), freeMb: Math.round((s.bavail * s.bsize) / 1048576) };
    } catch {
      return { totalMb: null, freeMb: null };
    }
  };
  const linux = () => {
    let p;
    try {
      p = parseProc(read('/proc/diskstats'), read('/proc/net/dev'));
    } catch {
      return { io: null, net: null };
    }
    const before = procAt;
    procAt = { ...p, at: now() };
    const secs = before && (procAt.at - before.at) / 1000;
    if (!secs) return { io: null, net: null };
    const rate = (a, b) => Math.max(0, a - b) / secs;
    return {
      io: { readKBs: kb(rate(p.read, before.read)), writeKBs: kb(rate(p.write, before.write)) },
      net: traffic(p.adapters.map((a) => {
        const old = before.adapters.find((o) => o.name === a.name) ?? a;
        return { name: a.name, down: rate(a.down, old.down), up: rate(a.up, old.up) };
      })),
    };
  };

  return async () => {
    const smi = await run('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'], 5000);
    const nvidia = smi ? parseSmiLoad(smi) : [];
    let gpus;
    let io;
    let net;
    if (platform === 'win32') {
      const w = parseWinUsage(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_USAGE], 20_000));
      // with no NVIDIA card the counters give one card's load; with one, nvidia-smi does
      gpus = allCards(nvidia.length ? nvidia : w.gpus, w.known);
      ({ io, net } = w);
    } else {
      gpus = nvidia.length ? nvidia : readSysfs();
      ({ io, net } = linux());
    }
    return { cpu: cpu(), ram: { totalMb: Math.round(os.totalmem() / 1048576), freeMb: Math.round(os.freemem() / 1048576) }, disk: { ...space(), readKBs: io?.readKBs ?? null, writeKBs: io?.writeKBs ?? null }, net, gpus };
  };
}

/** A sample at most every `maxAgeMs`, shared by whoever asks. */
export const usageSampler = ({ maxAgeMs = 4000, ...o } = {}) => gpuSampler({ maxAgeMs, sample: reader(o) });
