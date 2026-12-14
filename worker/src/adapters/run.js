// One process runner for every adapter: streams output, keeps a redacted copy on disk,
// counts error/warning lines, and kills the whole process tree on timeout or abort.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { redact } from '../store/redact.js';

const TAIL_BYTES = 4096;
const MAX_ERRORS = 20;
// CSI / OSC escape sequences and other control characters except tab and newline
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export const stripAnsi = (s) => s.replace(ANSI_RE, '');

/** Kills pid and all its children. Windows: taskkill /T; elsewhere the process group, then the pid. */
export function killTree(pid, { platform = process.platform } = {}) {
  if (!pid) return false;
  if (platform === 'win32') {
    const r = spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const quoteCmd = (a) => (/^[\w\-.:\\/=@,+]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`);

/** A .cmd/.bat file can only start through cmd.exe: build that call with safe quoting. */
export function spawnSpec(cmd, args, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    const line = [cmd, ...args].map(quoteCmd).join(' ');
    return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { cmd, args, verbatim: false };
}

/**
 * Runs a process to completion.
 * opts: cmd, args, cwd, env, timeoutMs, signal, outputFile, onOutput(text), patterns {error: RegExp[], warning: RegExp[]},
 *       verbatim (windowsVerbatimArguments).
 * Resolves { exit, signal, ms, timedOut, aborted, pid, outputFile, tail, errors, warnings, spawnError? }.
 */
export function runProcess(opts) {
  const { cmd, args = [], cwd, env, timeoutMs = 0, signal, outputFile, onOutput, patterns = {} } = opts;
  const started = Date.now();
  const spec = opts.verbatim ? { cmd, args, verbatim: true } : spawnSpec(cmd, args);
  let out = null;
  if (outputFile) {
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    out = fs.openSync(outputFile, 'w');
  }
  const errRe = patterns.error ?? [];
  const warnRe = patterns.warning ?? [];
  const errors = [];
  let warnings = 0;
  let errorCount = 0;
  let tail = '';
  const partial = { stdout: '', stderr: '' };

  const takeLine = (line) => {
    if (errRe.some((re) => re.test(line))) {
      errorCount++;
      if (errors.length < MAX_ERRORS) errors.push(line.trim().slice(0, 400));
    } else if (warnRe.some((re) => re.test(line))) warnings++;
  };
  const emit = (text) => {
    // redact whole lines only, so a secret is never split across two chunks
    const { value } = redact(text);
    if (out !== null) fs.writeSync(out, value);
    tail = (tail + value).slice(-TAIL_BYTES);
    for (const line of value.split('\n')) if (line) takeLine(stripAnsi(line).replace(/\r$/, ''));
    onOutput?.(value);
  };
  const feed = (stream, chunk) => {
    const text = partial[stream] + chunk;
    const cut = text.lastIndexOf('\n');
    if (cut < 0) {
      partial[stream] = text;
      // flush very long lines without a newline (progress bars) so the buffer stays bounded
      if (text.length > 64 * 1024) {
        partial[stream] = '';
        emit(text);
      }
      return;
    }
    partial[stream] = text.slice(cut + 1);
    emit(text.slice(0, cut + 1));
  };

  return new Promise((resolve) => {
    let child;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    const finish = (exit, sig, spawnError) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const s of ['stdout', 'stderr']) if (partial[s]) emit(partial[s] + '\n'), (partial[s] = '');
      if (out !== null) fs.closeSync(out);
      resolve({
        exit, signal: sig, ms: Date.now() - started, timedOut, aborted, pid: child?.pid ?? null,
        outputFile: outputFile ?? null, tail: stripAnsi(tail), errors, errorCount, warnings,
        ...(spawnError ? { spawnError } : {}),
      });
    };
    const onAbort = () => {
      aborted = true;
      killTree(child?.pid);
    };
    if (cwd && !fs.existsSync(cwd)) return finish(null, null, `working folder not found: ${cwd}`);
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd, env, windowsHide: true, windowsVerbatimArguments: spec.verbatim,
        detached: process.platform !== 'win32', // own process group, so the whole tree can be killed
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return finish(null, null, e.message);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => feed('stdout', c));
    child.stderr.on('data', (c) => feed('stderr', c));
    let spawnError = null;
    child.on('error', (e) => {
      spawnError = e.message;
    });
    child.on('close', (code, sig) => finish(code, sig, spawnError));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, timeoutMs);
    }
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** Starts a long-running program and returns at once. Output goes to logFile. */
export function startDetached({ cmd, args = [], cwd, env, logFile, show = true }) {
  const spec = spawnSpec(cmd, args);
  let fd = 'ignore';
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fd = fs.openSync(logFile, 'a');
  }
  const child = spawn(spec.cmd, spec.args, {
    cwd, env, detached: true, windowsHide: !show, windowsVerbatimArguments: spec.verbatim, stdio: ['ignore', fd, fd],
  });
  child.on('error', () => {});
  child.unref();
  if (typeof fd === 'number') fs.closeSync(fd);
  return child.pid;
}

/** Best-effort executable name of a live pid, used to refuse stopping a reused pid. */
export function processName(pid, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
      const m = /^"([^"]+)"/.exec(r.stdout.trim());
      return m ? m[1] : null;
    }
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return null;
  }
}
