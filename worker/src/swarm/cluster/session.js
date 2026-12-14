// A cluster session: for one or three hours, PCs that were invited and said yes give what they chose.
// Each PC keeps its own side of it (<state dir>/session.json) and counts the time on its own clock:
// only "how long is left" travels, so two clocks that disagree do not matter.
//   mine     the session this PC opened:            { id, until, sent: [uids that have the invitation] }
//   invites  what others asked of this PC:          { id, host, name, until, state: 'asked'|'joined'|'refused'|'left', give }
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../../jobs/checkpoint.js';
import { newId } from '../../ids.js';
import { ID_RE } from '../common.js';

export const MAX_MS = 3 * 3600_000;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

export class Sessions {
  constructor({ dir, now = Date.now }) {
    this.file = path.join(dir, 'session.json');
    this.now = now;
    let raw = {};
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    this.mine = raw.mine ?? null;
    this.invites = Array.isArray(raw.invites) ? raw.invites : [];
  }

  #save() {
    writeAtomic(this.file, { mine: this.mine, invites: this.invites });
  }

  start(ms) {
    if (!(ms > 0 && ms <= MAX_MS)) throw bad('a session lasts up to 3 hours');
    if (this.mine && this.mine.until > this.now()) throw bad('a session is open already: end it first', 409);
    this.mine = { id: newId('s'), until: this.now() + ms, sent: [] };
    this.#save();
    return this.mine;
  }

  end() {
    if (!this.mine || this.mine.until <= this.now()) throw bad('no session is open', 404);
    this.mine = { ...this.mine, until: this.now(), sent: [] }; // told again, so that the others stop
    this.#save();
    return this.mine;
  }

  /** The invitation reached that PC. */
  sent(uid) {
    if (this.mine && !this.mine.sent.includes(uid)) {
      this.mine.sent.push(uid);
      this.#save();
    }
  }

  /** What a host sends: a new invitation, or how long its session still lasts. */
  invite({ id, leftMs }, { uid, name }) {
    if (typeof id !== 'string' || !ID_RE.test(id) || !Number.isFinite(leftMs)) throw bad('not a session');
    const until = this.now() + Math.max(0, Math.min(MAX_MS, leftMs));
    const had = this.invites.find((x) => x.id === id);
    if (had && had.host !== uid) throw bad('that session is someone else\'s', 403);
    if (had) Object.assign(had, { until: Math.min(had.until, until), name });
    else {
      // one invitation from each PC: a new session of theirs replaces the old one
      this.invites = this.invites.filter((x) => x.host !== uid && x.until > this.now() - 24 * 3600_000).slice(-20);
      this.invites.push({ id, host: uid, name, until, state: 'asked', give: [] });
    }
    this.#save();
    return { id };
  }

  #answer(id, from, change) {
    const i = this.invites.find((x) => x.id === id && from.includes(x.state) && x.until > this.now());
    if (!i) throw bad('no such invitation', 404);
    Object.assign(i, change);
    this.#save();
    return i;
  }

  join(id, give, offered) {
    const list = [...new Set((Array.isArray(give) ? give : []).map(String))].filter((x) => offered.includes(x));
    if (!list.length) throw bad('choose at least one thing this PC offers');
    return this.#answer(id, ['asked', 'joined', 'refused', 'left'], { state: 'joined', give: list });
  }

  refuse(id) {
    return this.#answer(id, ['asked'], { state: 'refused', give: [] });
  }

  leave(id) {
    return this.#answer(id, ['joined'], { state: 'left', give: [] });
  }

  /** How long the session still lasts here (<= 0: over), or null when this PC has no part in it. */
  left(id) {
    if (this.mine?.id === id) return this.mine.until - this.now();
    const i = this.invites.find((x) => x.id === id && x.state === 'joined');
    return i ? i.until - this.now() : null;
  }

  /**
   * Until the session's time is up, whatever this PC answered: a PC that left still hands out pieces to
   * the others when it is its turn to coordinate. null: a session this PC never heard of.
   */
  timeLeft(id) {
    const s = this.mine?.id === id ? this.mine : this.invites.find((x) => x.id === id);
    return s ? s.until - this.now() : null;
  }

  /** Whether a piece of that kind, of a job in that session, may start here. */
  allows(id, type) {
    if (!(this.left(id) > 0)) return false;
    return this.mine?.id === id || !!this.invites.find((x) => x.id === id && x.state === 'joined' && x.give.includes(type));
  }

  /** What the host of a session may know about this PC's answer. */
  answersFor(host) {
    return this.invites.filter((x) => x.host === host && x.state === 'joined' && x.until > this.now()).map((x) => ({ id: x.id, give: x.give }));
  }

  get open() {
    return this.mine && this.mine.until > this.now() ? this.mine : null;
  }

  /** Somewhere in a session right now: this PC must not fall asleep. */
  get active() {
    return !!this.open || this.invites.some((x) => x.state === 'joined' && x.until > this.now());
  }
}
