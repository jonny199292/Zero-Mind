// The guard in front of Lupine's server, which has no login: a TCP relay that listens only on the given (Tailscale)
// address (or a home network one, when the worker was told "lan": true), refuses other networks, counts borrowers and bytes, and can stop new borrowers or cut everyone.
import net from 'node:net';
import { isLocal, isPrivate, isTailnet } from '../swarm/common.js';

export const clientIp = (a) => String(a ?? '').replace(/^::ffff:/i, '');

export function startRelay({ listen, port, target, log = () => {}, allow, maxBorrowers = Infinity, onSession = () => {}, now = Date.now }) {
  const local = isLocal(listen); // a test relay on 127.0.0.1 takes only loopback; a real one only the tailnet
  const home = isPrivate(listen);
  const permitted = allow ?? ((ip) => (local ? isLocal(ip) : home ? isPrivate(ip) : isTailnet(ip)));
  const socks = new Map(); // client socket -> { ip, up }
  const bytes = { in: 0, out: 0 };
  const clients = new Map(); // ip -> { since, in, out }, while it has a connection open
  const left = (ip) => {
    const s = clients.get(ip);
    if (!s || [...socks.values()].some((x) => x.ip === ip)) return;
    clients.delete(ip);
    log(`${ip} left`);
    onSession({ from: ip, start: s.since, end: now(), in: s.in, out: s.out });
  };
  const cutAll = () => {
    for (const [c, s] of socks) c.destroy(), s.up.destroy();
    socks.clear();
    for (const ip of [...clients.keys()]) left(ip);
  };
  let accepting = true;
  const borrowers = () => new Set([...socks.values()].map((s) => s.ip)).size;

  const server = net.createServer((c) => {
    const ip = clientIp(c.remoteAddress);
    // a borrower already connected may open more connections while the relay drains
    const known = [...socks.values()].some((s) => s.ip === ip);
    if (!permitted(ip) || (!known && (!accepting || borrowers() >= maxBorrowers))) return void c.destroy();
    const up = net.connect(target.port, target.host);
    if (!known) log(`${ip} is borrowing`);
    socks.set(c, { ip, up });
    const who = clients.get(ip) ?? { since: now(), in: 0, out: 0 };
    clients.set(ip, who);
    c.on('data', (d) => ((bytes.in += d.length), (who.in += d.length)));
    up.on('data', (d) => ((bytes.out += d.length), (who.out += d.length)));
    c.pipe(up).pipe(c);
    const end = () => {
      if (!socks.delete(c)) return;
      c.destroy();
      up.destroy();
      left(ip);
    };
    for (const s of [c, up]) s.on('error', end).on('close', end);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, listen, () => {
      server.off('error', reject);
      server.on('error', (e) => log(`relay: ${e.message}`));
      resolve({
        port: server.address().port,
        borrowers,
        bytes: () => ({ ...bytes }),
        clients: () => [...clients].map(([ip, s]) => ({ from: ip, since: s.since, in: s.in, out: s.out })),
        accept: (on) => (accepting = on),
        cut: cutAll,
        close: () => new Promise((r) => {
          cutAll();
          server.close(() => r());
        }),
      });
    });
  });
}
