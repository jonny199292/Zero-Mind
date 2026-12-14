// The lender side, run inside aihub-worker: one server on this PC (Lupine, or llama.cpp's rpc-server) while the worker
// is not paused, with the relay in front. Pausing stops new borrowers, waits for the current ones (or cuts them with
// `now`), then stops the server so games get the VRAM back.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killTree } from '../adapters/run.js';
import { readMetrics, smiGpus } from './lupine.js';
import { startRelay } from './relay.js';

export const LUPINE_PORT = 14833;
export const RELAY_PORT = 14834;
const RESTART_AFTER_MS = 5000;

/** Node says "spawn UNKNOWN" when Windows will not run a program at all. */
export const startError = (e, platform = process.platform) => (platform === 'win32' && e.code === 'UNKNOWN'
  ? 'Windows blocked the program, usually Smart App Control, which stops programs that are not signed (Event Viewer, CodeIntegrity)'
  : e.message);

export class Lender {
  /**
   * args/env: what the server is started with (Lupine takes its port from the environment).
   * probe({ logFile }): → { gpus: [{ name, totalMb, freeMb }] } once the server answers, else null.
   */
  constructor({ exe, listen, port = RELAY_PORT, serverPort = LUPINE_PORT, args = [], env = { LUPINE_PORT: String(serverPort) }, probe, label = 'gpu', serverName = 'Lupine server', maxBorrowers, logFile, log = () => {}, now = Date.now, onSession, spawn: start = spawn }) {
    Object.assign(this, { exe, listen, port, serverPort, args, env, label, serverName, maxBorrowers, logFile, log, now, onSession, spawn: start });
    this.total = { in: 0, out: 0 }; // bytes of relays already closed
    this.probe = probe ?? (async () => {
      const m = await readMetrics(`127.0.0.1:${serverPort}`, { timeoutMs: 1500 });
      return m && !m.gpus.length ? { ...m, gpus: await smiGpus() } : m;
    });
    this.child = null;
    this.relay = null;
    this.failedAt = 0;
    this.draining = false;
    this.problem = null;
    this.chain = Promise.resolve();
  }

  /** Brings the server and relay into line with the pause state. Calls run one at a time. */
  sync({ paused, now = false }) {
    const run = this.chain.then(() => this.#sync(paused, now));
    this.chain = run.catch(() => {});
    return run;
  }

  async #sync(paused, now) {
    if (paused) {
      if (!this.relay && !this.child) return;
      this.draining = true;
      this.relay?.accept(false);
      if (now) this.relay?.cut();
      if (now || !this.relay?.borrowers()) await this.#stop('paused: the GPU is free again');
      return;
    }
    this.draining = false;
    this.relay?.accept(true);
    if (!this.child && this.now() - this.failedAt >= RESTART_AFTER_MS) this.#start();
    if (!this.relay) {
      try {
        this.relay = await startRelay({ listen: this.listen, port: this.port, target: { host: '127.0.0.1', port: this.serverPort }, maxBorrowers: this.maxBorrowers, onSession: this.onSession, log: (m) => this.log(`${this.label}: ${m}`) });
        this.log(`${this.label}: lending on ${this.listen}:${this.relay.port}`);
      } catch (e) {
        this.problem = `relay: ${e.message}`;
      }
    }
  }

  #start() {
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    const out = fs.openSync(this.logFile, 'w'); // this run's log only: the probe reads it
    const script = /\.m?js$/i.test(this.exe); // a stand-in server in tests
    let child;
    try {
      child = this.spawn(script ? process.execPath : this.exe, script ? [this.exe, ...this.args] : this.args, {
        env: { ...process.env, ...this.env }, stdio: ['ignore', out, out], windowsHide: true, detached: process.platform !== 'win32',
      });
    } catch (e) {
      // Windows refuses some programs before they exist as processes
      this.failedAt = this.now();
      this.problem = `${this.serverName} cannot start: ${startError(e)}`;
      this.log(`${this.label}: ${this.problem}`);
      return;
    } finally {
      fs.closeSync(out);
    }
    const gone = (why) => {
      if (this.child !== child) return; // stopped by us
      this.child = null;
      this.failedAt = this.now();
      this.problem = `${this.serverName} ${why} (see ${this.logFile})`;
      this.log(`${this.label}: ${this.problem}`);
    };
    child.on('error', (e) => gone(`cannot start: ${startError(e)}`));
    child.on('exit', (code, sig) => gone(`exited with ${code ?? sig}`));
    this.child = child;
    this.problem = null;
  }

  async #stop(why) {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      if (child.pid) killTree(child.pid);
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000).unref?.())]);
    }
    const relay = this.relay;
    await relay?.close();
    if (relay) {
      const b = relay.bytes();
      this.total = { in: this.total.in + b.in, out: this.total.out + b.out };
    }
    this.relay = null;
    this.draining = false;
    if (child) this.log(`${this.label}: ${why}`);
  }

  /** What /health reports under `lend` or `rpc`. up: borrowers can use it now. */
  async health() {
    const m = this.child ? await this.probe({ logFile: this.logFile }) : null;
    const gpus = m?.gpus ?? [];
    return {
      port: this.relay?.port ?? this.port,
      up: !!(m && this.relay && !this.draining),
      draining: this.draining,
      borrowers: this.relay?.borrowers() ?? 0,
      clients: this.relay?.clients() ?? [],
      bytes: { in: this.total.in + (this.relay?.bytes().in ?? 0), out: this.total.out + (this.relay?.bytes().out ?? 0) },
      gpus: gpus.map((g) => ({ name: g.name, totalMb: g.totalMb, freeMb: g.freeMb })),
      vramFreeMb: gpus.length ? gpus.reduce((s, g) => s + (g.freeMb ?? 0), 0) : null,
      problem: this.problem,
    };
  }

  close() {
    return this.sync({ paused: true, now: true });
  }
}
