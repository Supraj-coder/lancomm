// Finds other copies of the app on the network. Three ways at once, because office networks
// commonly drop one or another: multicast, subnet broadcast, and a direct probe of each
// address in the subnet. The probe also opens this computer's own firewall for the reply.
const dgram = require('node:dgram');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { id: APP } = require('../product');

const GROUP = '239.77.71.80';
const BEACON_MS = 5000;
const SWEEP_MS = 60000;
const MAX_SWEEP = 1024;
const PROTOCOL = 2; // devices with different numbers cannot talk to each other

const toInt = (ip) => ip.split('.').reduce((n, p) => n * 256 + Number(p), 0);
const toIp = (n) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

function lanInterfaces() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    if (/^(docker|br-|veth|virbr|vmnet|vboxnet|tailscale|utun)/.test(name)) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) out.push({ name, address: a.address, netmask: a.netmask });
    }
  }
  return out;
}

function subnet({ address, netmask }) {
  const size = 2 ** 32 - toInt(netmask);
  const base = Math.floor(toInt(address) / size) * size;
  // On a very large subnet only the 256 addresses around this computer are probed.
  const from = size > MAX_SWEEP ? Math.floor(toInt(address) / 256) * 256 : base;
  const hosts = [];
  for (let n = from + 1; n < from + Math.min(size, size > MAX_SWEEP ? 256 : size) - 1; n++) {
    const ip = toIp(n);
    if (ip !== address) hosts.push(ip);
  }
  return { broadcast: toIp(base + size - 1), hosts };
}

class Discovery extends EventEmitter {
  constructor({ id, boot, udpPort, tcpPort, sweep = true }) {
    super();
    Object.assign(this, { id, boot, udpPort, tcpPort, sweepOn: sweep });
    this.senders = new Map();
    this.known = () => []; // addresses to greet directly, set by the owner
    this.quiet = () => false; // whether to only listen
    this.welcome = () => true; // whether to take notice of, and answer, this id
  }

  async start() {
    this.socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket.on('message', (buf, from) => this._heard(buf, from));
    await new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(this.udpPort, () => { this.socket.off('error', reject); resolve(); });
    });
    this.socket.on('error', () => {});
    this.socket.setBroadcast(true);
    this._beat();
    this.timers = [setInterval(() => this._beat(), BEACON_MS)];
    if (this.sweepOn) {
      this.sweep();
      this.timers.push(setInterval(() => this.sweep(), SWEEP_MS));
    }
  }

  _packet(reply = false) {
    return Buffer.from(JSON.stringify({ app: APP, v: PROTOCOL, id: this.id, boot: this.boot, port: this.tcpPort, reply }));
  }

  _send(socket, packet, ip) {
    try { socket.send(packet, this.udpPort, ip, () => {}); } catch { /* interface went away */ }
  }

  // Interfaces come and go (Wi-Fi to cable, sleep), so each beat looks at them again.
  _beat() {
    const ifaces = lanInterfaces();
    const live = new Set(ifaces.map((i) => i.address));
    for (const [ip, s] of this.senders) {
      if (!live.has(ip)) { s.close(); this.senders.delete(ip); }
    }
    const packet = this._packet();
    const quiet = this.quiet();
    for (const iface of ifaces) {
      if (!this.senders.has(iface.address)) {
        const s = dgram.createSocket('udp4');
        s.on('error', () => {});
        this.senders.set(iface.address, s);
        s.bind(0, iface.address, () => {
          try { s.setMulticastInterface(iface.address); s.setMulticastTTL(1); } catch { /* ignore */ }
          if (!quiet) this._send(s, packet, GROUP);
        });
        try { this.socket.addMembership(GROUP, iface.address); } catch { /* already a member */ }
        if (this.sweepOn && this.timers) this.sweep();
      } else if (!quiet) {
        this._send(this.senders.get(iface.address), packet, GROUP);
      }
      if (!quiet) this._send(this.socket, packet, subnet(iface).broadcast);
    }
    if (!quiet) for (const ip of this.known()) this._send(this.socket, packet, ip);
  }

  async sweep() {
    if (this.quiet()) return;
    const packet = this._packet();
    for (const iface of lanInterfaces()) {
      const { hosts } = subnet(iface);
      for (let i = 0; i < hosts.length; i += 32) {
        if (this.stopped) return;
        for (const ip of hosts.slice(i, i + 32)) this._send(this.socket, packet, ip);
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  }

  greet(ip) { this._send(this.socket, this._packet(), ip); }

  _heard(buf, from) {
    let p;
    try { p = JSON.parse(buf.toString()); } catch { return; }
    if (!p || p.app !== APP || typeof p.id !== 'string') return;
    // Our own voice coming back; the same id from another start is a twin, which the node looks into.
    if (p.id === this.id && p.boot === this.boot || !this.welcome(p.id)) return;
    if (p.v !== PROTOCOL) return void this.emit('other-version', { id: p.id, ip: from.address, older: !(p.v > PROTOCOL) });
    if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) return;
    if (!p.reply) this._send(this.socket, this._packet(true), from.address);
    this.emit('peer', { id: p.id, ip: from.address, port: p.port });
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    (this.timers || []).forEach(clearInterval);
    for (const s of this.senders.values()) s.close();
    try { this.socket?.close(); } catch { /* it never opened */ }
  }
}

module.exports = { PROTOCOL, Discovery, lanInterfaces, subnet };
