// The waiting line of one PC, kept by the PC that has the resource: who was told "busy" comes back and
// keeps their place; a place not asked about for 30 s is gone. The owner's own work goes to the front.
export const TICKET_MS = 30_000;

export class Line {
  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.tickets = [];
  }

  #sweep() {
    this.tickets = this.tickets.filter((t) => t.until > this.now());
  }

  /** key: the job (or the PC) that asks. Returns its place, 1 first. */
  place(key, { local = false } = {}) {
    this.#sweep();
    let t = this.tickets.find((x) => x.key === key);
    if (!t) this.tickets.push((t = { key, local, at: this.now() }));
    t.until = this.now() + TICKET_MS;
    this.tickets.sort((a, b) => Number(b.local) - Number(a.local) || a.at - b.at);
    return this.tickets.indexOf(t) + 1;
  }

  /** Takes the slot when it is this one's turn: true. Else it keeps its place: the place. */
  take(key, free, o) {
    const at = this.place(key, o);
    if (at > free) return at;
    this.tickets.splice(at - 1, 1);
    return true;
  }

  get length() {
    this.#sweep();
    return this.tickets.length;
  }
}
