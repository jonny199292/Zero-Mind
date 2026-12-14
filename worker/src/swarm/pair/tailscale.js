// The two things asked of Tailscale: which devices there are, and who is behind an address.
// It already encrypts the link and knows the account of every device, so pairing builds on that.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { isTailnet } from '../common.js';

const WINDOWS = 'C:\\Program Files\\Tailscale\\tailscale.exe';
const program = () => (process.platform === 'win32' && fs.existsSync(WINDOWS) ? WINDOWS : 'tailscale');

/** What `tailscale <args>` printed. The whole of it, unchanged: it is JSON. */
const output = (args, timeout = 8000) => new Promise((resolve, reject) => {
  execFile(program(), args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (e, stdout, stderr) => {
    if (e?.code === 'ENOENT') return reject(new Error('Tailscale is not installed here'));
    if (e) return reject(new Error(`tailscale ${args[0]} failed: ${String(stderr).trim().split('\n').pop() || e.message}`));
    resolve(stdout);
  });
});

async function json(args, run) {
  const text = await run(args);
  return JSON.parse(text.slice(text.indexOf('{')));
}

const ipv4 = (list) => (list ?? []).find((ip) => isTailnet(ip)) ?? null;

/** This PC and the devices Tailscale knows: {ip, name, os, online, self, path: 'direct' | 'relay x' | ''}. */
export async function devices({ run = output } = {}) {
  const s = await json(['status', '--json'], run);
  if (s.BackendState && s.BackendState !== 'Running') throw new Error(`Tailscale is not connected (${s.BackendState})`);
  return [{ ...s.Self, self: true }, ...Object.values(s.Peer ?? {})]
    .map((d) => ({ ip: ipv4(d.TailscaleIPs), name: String(d.HostName ?? ''), os: String(d.OS ?? ''), online: d.self ? true : Boolean(d.Online), self: Boolean(d.self), path: d.CurAddr ? 'direct' : d.Active && d.Relay ? `relay ${d.Relay}` : '' }))
    .filter((d) => d.ip);
}

/** Joins the network of whoever made this one-off key. The key goes in a file: a command line is readable by others. */
export async function join(keyFile, { run = output, platform = process.platform } = {}) {
  // on Windows the connection would drop with the last program that asked for it, unless unattended
  await run(['up', `--auth-key=file:${keyFile}`, '--timeout=30s', ...(platform === 'win32' ? ['--unattended'] : [])], 40_000);
}

/** Why this Windows user may not talk to Tailscale (someone else's session holds it), or null. */
export async function refusal({ run = output } = {}) {
  try {
    await run(['status', '--json']);
    return null;
  } catch (e) {
    return /server mode|not allowed|401|access is denied/i.test(e.message) ? e.message : null;
  }
}

/** The account and device name behind a Tailscale address, or null. */
export async function whois(ip, { run = output } = {}) {
  if (!isTailnet(ip)) return null;
  try {
    const w = await json(['whois', '--json', ip], run);
    const account = w.UserProfile?.LoginName;
    const device = String(w.Node?.ComputedName ?? w.Node?.Name ?? '');
    // every tagged device has the same account name: the device is who is asking
    const login = account === 'tagged-devices' ? `${device} (${(w.Node?.Tags ?? []).join(', ') || 'tagged'})` : account;
    return login ? { login: String(login), device } : null;
  } catch {
    return null;
  }
}
