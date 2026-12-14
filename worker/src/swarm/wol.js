// Wake-on-LAN: a "magic packet" wakes a sleeping PC on the same home network (its firmware and network
// card must allow it). It does not cross Tailscale or the internet.
import dgram from 'node:dgram';
import os from 'node:os';

export const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const home = (a) => a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);

/** The cards of this PC that sit on a home network: what another PC needs to wake it. */
export function homeMacs(interfaces = os.networkInterfaces()) {
  return [...new Set(Object.values(interfaces).flat().filter((a) => home(a) && MAC_RE.test(a.mac) && a.mac !== '00:00:00:00:00:00').map((a) => a.mac.toLowerCase()))];
}

export function magicPacket(mac) {
  if (!MAC_RE.test(mac)) throw new Error('not a network card address');
  const b = Buffer.from(mac.replaceAll(':', ''), 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(b)]);
}

/** The broadcast address of every home network this PC is on. */
export function broadcasts(interfaces = os.networkInterfaces()) {
  const out = Object.values(interfaces).flat().filter(home).map((a) => {
    const mask = a.netmask.split('.').map(Number);
    return a.address.split('.').map((x, i) => (Number(x) & mask[i]) | (~mask[i] & 255)).join('.');
  });
  return [...new Set(out)];
}

export async function wake(macs, { to = broadcasts(), port = 9 } = {}) {
  if (!to.length) throw new Error('this PC is on no home network');
  // one socket for each network, so that each packet leaves through its own card
  for (const address of to) {
    const s = dgram.createSocket('udp4');
    try {
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.bind(0, () => (s.setBroadcast(true), resolve()));
      });
      for (const mac of macs) await new Promise((resolve, reject) => s.send(magicPacket(mac), port, address, (e) => (e ? reject(e) : resolve())));
    } finally {
      s.close();
    }
  }
  return { sent: macs.length, networks: to.length };
}
