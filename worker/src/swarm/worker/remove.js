// "Remove all" for the portable folder. Sterge-tot.cmd asks, this stops the worker, takes its start at
// sign-in and deletes what the worker made; the script then deletes itself and node.exe, which cannot
// delete itself. Only those names go: anything else in the folder is someone's own and stays.
import fs from 'node:fs';
import path from 'node:path';
import { autostart, startupDir } from './startup.js';

export const REMOVE_CMD = `@echo off
rem aihub worker: removes it from this PC.
rem No setlocal: ending it would bring the current folder back into the one being deleted.
cd /d "%~dp0"
if not exist "node\\node.exe" (echo Nu gasesc node\\node.exe in acest folder. & pause & exit /b 1)
set "APP=app"
if exist "data\\current.txt" set /p APP=<"data\\current.txt"
echo Scot aihub worker din: "%~dp0"
echo Se sterg folderele app, versions, data si work: programul, setarile, prietenii acceptati, lucrarile
echo si modelele descarcate. Tailscale ramane: se dezinstaleaza separat, din Windows.
set "OK="
set /p OK=Scrie DA si apasa Enter:
if /i not "%OK%"=="DA" exit /b 0
node\\node.exe "%APP%\\bin\\aihub-worker.js" remove --root "%~dp0."
if errorlevel 1 (pause & exit /b 1)
set "HERE=%~dp0"
set "DIR=%HERE:~0,-1%"
cd /d "%TEMP%"
(goto) 2>nul & del /q "%HERE%node\\node.exe" "%HERE%node\\LICENSE" "%HERE%Porneste.cmd" "%HERE%CITESTE.txt" "%HERE%Sterge-tot.cmd" & rmdir "%HERE%node" & rmdir "%DIR%" && (echo Gata, nu a mai ramas nimic.) || (echo In folder au ramas lucruri care nu sunt ale aihub.) & pause
`.replaceAll('\n', '\r\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Asks the worker that runs from this folder to stop, and waits for it. False: it is still there. */
async function stopRunning(data, waitMs) {
  let page;
  try {
    page = JSON.parse(fs.readFileSync(path.join(data, 'page.json'), 'utf8'));
  } catch {
    return true;
  }
  const call = (method, pathname) => fetch(`http://127.0.0.1:${page.port}/api${pathname}`, { method, headers: { authorization: `Bearer ${page.token}` }, ...(method === 'POST' && { body: '{}' }), signal: AbortSignal.timeout(3000) });
  // nothing answers: a page.json left behind
  if (!(await call('POST', '/stop').then((r) => r.ok, () => false))) return true;
  for (const end = Date.now() + waitMs; Date.now() < end; await sleep(150)) {
    if (!fs.existsSync(path.join(data, 'page.json'))) return true;
  }
  return false;
}

export async function removeWorker({ root, startup = startupDir(), print = console.log, waitMs = 20_000 }) {
  const data = path.join(root, 'data');
  if (!fs.existsSync(path.join(root, 'Porneste.cmd'))) throw new Error(`${root} is not an aihub worker folder (no Porneste.cmd): nothing removed`);
  if (!(await stopRunning(data, waitMs))) throw new Error('Worker-ul nu s-a oprit. Inchide fereastra lui si incearca din nou.');
  if (startup && autostart(startup, root).get()) {
    autostart(startup, root).set(false);
    print('Scos din pornirea odata cu Windows.');
  }
  let elsewhere = null;
  try {
    const file = path.join(data, 'worker.json');
    const work = path.resolve(data, JSON.parse(fs.readFileSync(file, 'utf8')).workDir ?? 'work');
    if (path.relative(root, work).startsWith('..') || path.isAbsolute(path.relative(root, work))) elsewhere = work;
  } catch {}
  for (const name of ['app', 'versions', 'data', 'work']) fs.rmSync(path.join(root, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (elsewhere) print(`Folderul de lucru din afara acestui folder a ramas: ${elsewhere}`);
}
