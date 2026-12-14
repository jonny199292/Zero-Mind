// "Start with Windows" for the portable worker: one small script in the user's Startup folder.
import fs from 'node:fs';
import path from 'node:path';

/** The user's Startup folder: what Windows runs at sign-in. Null elsewhere. */
export function startupDir({ env = process.env, platform = process.platform } = {}) {
  return platform === 'win32' && env.APPDATA ? path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null;
}

/** The script in `dir` that opens this folder's Porneste.cmd minimized. */
export function autostart(dir, root) {
  const file = path.join(dir, 'aihub-worker.cmd');
  const text = [
    '@echo off',
    'rem aihub worker: starts at sign-in. Untick it on the worker page, or delete this file.',
    'chcp 65001 >nul',
    `cd /d "${path.resolve(root).replaceAll('%', '%%')}" || exit /b`,
    'set AIHUB_NO_BROWSER=1',
    'start "aihub worker" /min cmd /d /c .\\Porneste.cmd',
    '',
  ].join('\r\n');
  return {
    // only when it points here: a moved folder shows as unticked
    get: () => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text,
    set: (on) => (on ? fs.writeFileSync(file, text) : fs.rmSync(file, { force: true })),
  };
}
