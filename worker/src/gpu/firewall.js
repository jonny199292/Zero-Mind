// Lupine listens on every address and has no login: a firewall rule keeps its port off the network. That rule
// is Windows Firewall's, and Windows ignores it when another firewall (an antivirus suite's) has taken over.
import { execFile } from 'node:child_process';

const ASK = '(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName FirewallProduct -ErrorAction SilentlyContinue).displayName';

/** The names of the other firewalls registered on this PC ('' when Windows' own decides, or not Windows). */
export function otherFirewall({ platform = process.platform, run = execFile } = {}) {
  if (platform !== 'win32') return Promise.resolve('');
  return new Promise((resolve) => run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ASK], { windowsHide: true, timeout: 30_000 }, (e, out) => resolve(String(out ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(', '))));
}

export const exposedNotice = (product, port) => `not lending the GPU: ${product} decides what comes in on this PC, not Windows Firewall, so the rule that keeps Lupine's port ${port} (no login) off the network does nothing. Block TCP ${port} in ${product}, check from the other PC with \`aihub swarm check\`, then set "portBlocked": true beside "lend" in worker.json.`;
