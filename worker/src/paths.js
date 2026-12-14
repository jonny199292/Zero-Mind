// Where the hub keeps its data, and the IPC endpoint name, per OS.
// Code and data are separate: a reinstall never touches memory.
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const short = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);

/** Data directory: AIHUB_HOME, else %APPDATA%\aihub (Windows) or $XDG_DATA_HOME/aihub (Linux). */
export function dataDir({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (env.AIHUB_HOME) return p.resolve(env.AIHUB_HOME);
  if (platform === 'win32') return p.join(env.APPDATA || p.join(home, 'AppData', 'Roaming'), 'aihub');
  return p.join(env.XDG_DATA_HOME || p.join(home, '.local', 'share'), 'aihub');
}

/**
 * IPC endpoint: a named pipe on Windows, a unix socket inside the data dir elsewhere.
 * The pipe name carries a hash of the data dir so hubs with different homes never collide.
 * Unix socket paths are limited to ~104 bytes: long data dirs fall back to the temp dir.
 */
export function ipcPath({ platform = process.platform, dir, user = safeUser(), tmp = os.tmpdir() }) {
  if (platform === 'win32') return `\\\\.\\pipe\\aihub-${user}-${short(dir.toLowerCase())}`;
  const inside = path.posix.join(dir, 'aihub.sock');
  return Buffer.byteLength(inside) <= 100 ? inside : path.posix.join(tmp, `aihub-${user}-${short(dir)}.sock`);
}

function safeUser() {
  try {
    return os.userInfo().username.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 32) || 'user';
  } catch {
    return 'user';
  }
}

/** Every file and folder the hub uses. */
export function resolvePaths(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const dir = dataDir({ ...opts, platform });
  const p = platform === 'win32' ? path.win32 : path.posix;
  return {
    dir,
    log: p.join(dir, 'log'),
    index: p.join(dir, 'index.db'),
    hot: p.join(dir, 'hot.json'),
    checkpoints: p.join(dir, 'checkpoints'),
    skills: p.join(dir, 'skills'),
    skillsDb: p.join(dir, 'skills.db'),
    issuesDb: p.join(dir, 'issues.db'),
    relayDb: p.join(dir, 'relay.db'),
    usageDb: p.join(dir, 'usage.db'),
    screens: p.join(dir, 'screens.json'),
    convs: p.join(dir, 'convs.json'),
    convsTopics: p.join(dir, 'convs-topics.json'),
    orch: p.join(dir, 'orch'),
    token: p.join(dir, 'token'),
    lock: p.join(dir, 'hub.lock'),
    hubLog: p.join(dir, 'hub.log'),
    ipc: ipcPath({ platform, dir, user: opts.user, tmp: opts.tmp }),
  };
}
