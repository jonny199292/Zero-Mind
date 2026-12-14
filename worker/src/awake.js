// Keeps this PC from going to sleep while something needs it: a worker a hub can reach, a dispatcher with work
// running. The power settings are not touched. A helper process holds the request, and it ends when its input
// closes, so it also ends if we are killed. The screen may still turn off.
import { spawn } from 'node:child_process';

// ES_CONTINUOUS | ES_SYSTEM_REQUIRED, then wait
const WINDOWS = `Add-Type -Namespace aihub -Name power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'; [void][aihub.power]::SetThreadExecutionState([uint32]2147483649); $null = [Console]::In.ReadToEnd()`;

export function keepAwake({ platform = process.platform, run = spawn, log = () => {} } = {}) {
  let child = null;
  let failed = false;
  const command = platform === 'win32' ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS]]
    : platform === 'linux' ? ['systemd-inhibit', ['--what=sleep', '--who=aihub', '--why=aihub is in use', 'cat']]
      : null;
  const fail = (why) => {
    child = null;
    if (!failed) log(`cannot keep this PC awake: ${why}`);
    failed = true; // not tried again every few seconds
  };
  return {
    set(on) {
      if (!on) {
        const c = child;
        child = null;
        return void c?.stdin.end();
      }
      if (child || failed || !command) return;
      const c = run(...command, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      child = c;
      c.on('error', (e) => child === c && fail(e.message));
      c.on('exit', (code) => child === c && fail(`the helper ended with ${code}`));
      c.stdin.on('error', () => {});
    },
  };
}
