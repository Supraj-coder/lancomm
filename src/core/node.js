// One running copy of LANComm: its links to the others, the rooms it shares with each of
// them, and the messages and files it holds.
const tls = require('node:tls');
const nodeNet = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { EventEmitter } = require('node:events');
const { writeFrame, readFrames } = require('./wire');
const { loadIdentity, peerIdOfSocket, verify } = require('./identity');
const { Store } = require('./store');
const { Discovery, PROTOCOL } = require('./discovery');
const { version: VERSION, port: BASE_PORT } = require('../product');

const EVERYONE = 'everyone';
const LINK_DEAD_MS = 20000;
const RESYNC_MS = 10 * 60000;
const AUTO_DOWNLOAD = 25 * 1024 * 1024;
const AUTO_DOWNLOAD_AGE = 7 * 864e5;
const SPARE_DISK = 50 * 1024 * 1024;
const MAX_TEXT = 20000;
const MAX_SKEW = 60000;
const PARALLEL_DOWNLOADS = 3;
const MAX_WAIT = 15000;
const TRUST_MS = 30 * 864e5; // how long what Tailscale last said about who is a member holds without asking it again
const KINDS = ['text', 'file', 'call', 'delete'];

const isId = (s) => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
const isMessageId = (s) => typeof s === 'string' && /^[0-9a-f-]{36}$/.test(s);
// An id is worked out from its writer, so nobody can give another person's message id to their
// own text. The 8 marks such an id; those of 1.1.0 were random and carry a 4.
const messageId = (from, nonce) => {
  const h = crypto.createHash('sha256').update(`${from} ${nonce}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(12, 15)}-${h.slice(15, 19)}-${h.slice(19, 31)}`;
};
const numbers = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([k, v]) => isId(k) && Number.isFinite(v)).slice(0, 2500));
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').trim().slice(0, 40);
const dmRoom = (a, b) => `d-${[a, b].sort().join('-')}`;
const messageText = (m) => JSON.stringify(['lancomm-message-1', m.id, m.room, m.from, m.name, m.ts, m.kind, m.text,
  m.file ? [m.file.name, m.file.size, m.file.sha256] : null]);
const groupText = (g) => JSON.stringify(['lancomm-group-1', g.id, g.rev, g.name, g.members, g.names, g.former, !!g.deleted]);
const leaveText = (id, rev) => JSON.stringify(['lancomm-leave-1', id, rev]);
// Who is in a group: those its owner listed, less those who have left since.
const membersOf = (g) => g.members.filter((m) => !(g.left?.[m]?.rev >= g.rev));
const ownerOf = (id) => /^g-([0-9a-f]{32})-[0-9a-f]{16}$/.exec(id)?.[1];
const isNewer = (a, b) => { const [x, y] = [a, b].map((v) => String(v).split('.').map(Number)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

function safeFileName(name) {
  let s = path.basename(String(name).replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff<>:"/\\|?*]/g, '_').replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)) s = `_${s}`;
  const ext = path.extname(s).slice(0, 20).replace(/[. ]+$/, '');
  return (s.slice(0, s.length - path.extname(s).length).slice(0, 120) + ext) || 'file';
}

async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

class Node extends EventEmitter {
  constructor({ dir, device = null, downloads, host, platform, udpPort = BASE_PORT, tcpPorts, discovery = true, sweep = true, net = null, login = '' }) {
    super();
    Object.assign(this, { dir, device, downloads, host, platform, udpPort, useDiscovery: discovery, sweep, net, login }); // net: the Tailscale network, before the local one; login: whose it is
    this.tcpPorts = tcpPorts || Array.from({ length: 9 }, (_, i) => BASE_PORT + i);
    this._clear();
  }

  _clear() {
    this.stopped = false;
    this.boot = crypto.randomUUID();
    this.sockets = new Set(); // every open connection
    this.links = new Map(); // peer id -> { socket, boot, initiator, seen }
    this.dials = new Map(); // address -> { busy, next, wait }
    this.dead = new Set(); // files that could not be had, not to be tried again unless asked for
    this.asked = new Set(); // files someone here pressed Download on
    this.retry = new Map(); // message id -> { at, wait } after a download was cut off
    this.wanted = new Set(); // addresses just added by hand: someone removed who answers there is restored
    this.heard = new Map(); // peer id -> { since, last } for peers heard but not linked
    this.transfers = new Map(); // message id -> { got, size, state }
    this.queue = [];
    this.gives = new Map(); // token -> resolve(socket), for files the other side must send to us
    this.others = new Map(); // id -> { older, last } for devices whose version cannot talk to this one
    this.late = new Map(); // room -> { count, m, timer }: what came since its last notice
  }

  async start(anew = false) {
    this.me = await loadIdentity(this.dir, this.device, anew);
    this.store = new Store(this.dir);
    this.store.onproblem = (text) => this.emit('problem', text);
    this.state = this.store.state;
    fs.mkdirSync(path.join(this.dir, 'files'), { recursive: true });
    this.server = tls.createServer({
      key: this.me.key, cert: this.me.cert, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.3', handshakeTimeout: 8000,
    }, (socket) => this._accepted(socket));
    this.server.on('tlsClientError', () => {});
    if (this.net) {
      this.port = this.net.port;
      this.net.onconnection = (socket) => this.server.emit('connection', socket);
      this.onnet = () => { this._members(); this._reach(); };
      this.net.on('state', this.onnet);
      this.onnet();
      // Without the local network there is still Tailscale.
      await this._startLocal().catch((e) => { console.error('local network', e.message); this.discovery?.stop(); this.discovery = null; });
    } else {
      this.port = this.localPort = await this._listen(this.server);
      if (this.useDiscovery) await this._discover();
    }
    if (this.stopped) return void this.discovery?.stop();
    this.timers = [setInterval(() => this._tick(), 5000), setInterval(() => {
      for (const id of this.links.keys()) this._offerHistory(id);
    }, RESYNC_MS)];
  }

  async _discover() {
    this.discovery = new Discovery({ id: this.me.id, boot: this.boot, udpPort: this.udpPort, tcpPort: this.localPort, sweep: this.sweep });
    this.discovery.known = () => [...new Set([
      ...Object.entries(this.state.people).filter(([id]) => !this.links.has(id)).map(([, p]) => p.ip),
      ...(this.state.settings.addresses || []),
    ])].filter(Boolean);
    this.discovery.on('peer', (p) => this._heardPeer(p));
    this.discovery.on('other-version', ({ id, older }) => { this.others.set(id, { older, last: Date.now() }); });
    if (this.net) {
      this.discovery.quiet = () => !!this.net.state.up;
      this.discovery.welcome = (id) => this._trusted(id);
      this.discovery.known = () => Object.entries(this.state.people).filter(([id, p]) => p.local && !this.links.has(id) && this._trusted(id)).map(([, p]) => p.local.ip);
    }
    await this.discovery.start();
  }

  // ---- the local network, for when there is no internet ------------------------------
  //
  // Tailscale says who is who, and only it does. Whoever it has shown to be a member, and so
  // connected here once, is known by their key from then on, and with that same key they are
  // the same person when they come over the local network. Nobody else is answered there. This
  // device looks for them only while it has no connection to Tailscale, but always listens,
  // because the other one may be without it alone.

  async _startLocal() {
    this.local = nodeNet.createServer((socket) => {
      // Tailscale's own come from this computer. Nothing else on it may look like one of them.
      if (/^(::ffff:)?127\./.test(socket.remoteAddress || '127.')) return socket.destroy();
      this.server.emit('connection', socket);
    });
    this.localPort = await this._listen(this.local);
    if (this.stopped) return this.local.close();
    if (this.useDiscovery) await this._discover();
  }

  _trusted(id) {
    const p = Object.hasOwn(this.state.people, id) ? this.state.people[id] : null;
    // Without Tailscale nobody says that this device's own sign-in has run out, so that is looked at here.
    const { cut, expires } = this.state;
    return !!p?.member && !cut && !(expires && expires < Date.now()) && Date.now() - (this.state.confirmed || 0) < TRUST_MS;
  }

  // Takes over from Tailscale who is a member now, and whether this account still is.
  _members() {
    const s = this.net.state;
    const was = JSON.stringify([this.state.cut, Object.values(this.state.people).map((p) => [p.member, p.email])]);
    const other = s.state === 'Running' && s.login && s.login !== this.login;
    if (other || s.state === 'NeedsLogin' || s.state === 'NeedsMachineAuth') this.state.cut = true;
    else if (s.state === 'Running' && s.up) {
      this.state.cut = false;
      if (this.state.expires !== (s.expires || 0)) { this.state.expires = s.expires || 0; this.store.save(); }
      for (const [id, p] of Object.entries(this.state.people)) {
        const login = p.ip && this.net.who(p.ip)?.login;
        const link = this.links.get(id);
        if (login && link && !link.socket.local) p.email = login;
        p.member = !!login && login === p.email;
      }
    }
    if (!this.state.cut && s.up && Date.now() - (this.state.confirmed || 0) > 36e5) { this.state.confirmed = Date.now(); this.store.save(); }
    if (was !== JSON.stringify([this.state.cut, Object.values(this.state.people).map((p) => [p.member, p.email])])) this.store.save();
    for (const [id, l] of this.links) if (l.socket.local && !this._trusted(id)) l.socket.destroy();
    if (this.up !== !!s.up) {
      this.up = !!s.up;
      if (!this.up) this.discovery?.sweep();
    }
  }

  async _listen(server) {
    for (const port of this.tcpPorts) {
      const ok = await new Promise((resolve, reject) => {
        const failed = (e) => (e.code === 'EADDRINUSE' || e.code === 'EACCES' ? resolve(false) : reject(e));
        server.once('error', failed);
        server.listen(port, '0.0.0.0', () => { server.off('error', failed); resolve(true); });
      });
      if (ok) return server.address().port;
    }
    throw new Error(`Ports ${this.tcpPorts[0]} to ${this.tcpPorts.at(-1)} are all in use on this computer.`);
  }

  stop() {
    this.stopped = true;
    for (const l of this.late.values()) clearTimeout(l.timer);
    (this.timers || []).forEach(clearInterval);
    if (this.discovery) this.discovery.stop();
    for (const socket of this.sockets) socket.destroy(); // also those still being made, and files on their way
    if (this.net) {
      this.net.off('state', this.onnet);
      this.net.onconnection = null;
      this.local?.close();
    } else this.server.close();
    this.store.close();
  }

  // ---- links -------------------------------------------------------------------------

  _heardPeer({ id, ip, port }) {
    if (this.net) return this.links.has(id) ? undefined : this.dial(ip, port, true);
    if (id === this.me.id) return this.dial(ip, port); // a twin: see _twin
    if (this.links.has(id)) return;
    const now = Date.now();
    const h = this.heard.get(id);
    this.heard.set(id, { since: h && now - h.last < 30000 ? h.since : now, last: now, ip });
    this.dial(ip, port);
  }

  // On the Tailscale network nobody has to be looked for: it says which devices have this app
  // and which of them are connected. One that is and yet cannot be reached is held back by the
  // network's own rules, or is only just starting.
  _reach() {
    const linked = new Set([...this.links.keys()].map((id) => this.state.people[id]?.ip));
    const now = Date.now();
    for (const p of this.net.state.peers) {
      if (!p.online || linked.has(p.ip)) continue;
      this.dial(p.ip, this.port);
      if (!this.net.state.up) continue; // it is this device that cannot reach anyone
      const id = Object.keys(this.state.people).find((x) => this.state.people[x].ip === p.ip) || `at-${p.ip}`;
      this.heard.set(id, { since: this.heard.get(id)?.since || now, last: now, ip: p.ip, name: p.name, email: p.login });
    }
  }

  _addressOf(socket) { return socket.peerIp || (this.net && !socket.local ? this.net.addressOf(socket) : (socket.remoteAddress || '').replace('::ffff:', '')); }

  // local: over the local network, though there is Tailscale
  dial(ip, port, local = false) {
    const key = `${ip}:${port}`;
    const d = this.dials.get(key) || { busy: false, next: 0, wait: 2000 };
    if (d.busy || Date.now() < d.next) return;
    d.busy = true;
    this.dials.set(key, d);
    const socket = this._connect(ip, port, local);
    const settle = (ok) => {
      if (!d.busy) return;
      d.busy = false;
      d.wait = ok ? 2000 : Math.min(d.wait * 2, MAX_WAIT);
      d.next = Date.now() + (ok ? 2000 : d.wait);
    };
    socket.on('error', () => settle(false));
    socket.on('close', () => settle(false));
    socket.on('secureConnect', () => {
      const id = peerIdOfSocket(socket);
      if (!id || (local && !this._trusted(id))) return socket.destroy();
      settle(true);
      this._hello(socket);
      if (id === this.me.id) return readFrames(socket, (f) => this._twin(socket, f));
      readFrames(socket, (f) => this._frame(id, socket, this.me.id, f));
    });
  }

  _keepTrack(socket) {
    if (this.stopped) return void socket.destroy();
    const all = this.sockets;
    all.add(socket);
    socket.once('close', () => all.delete(socket));
  }

  _connect(ip, port, local = false) {
    const way = this.net && !local ? { socket: this.net.connect(ip, port) } : { host: ip, port };
    const socket = tls.connect({ ...way, key: this.me.key, cert: this.me.cert, rejectUnauthorized: false, minVersion: 'TLSv1.3' });
    socket.peerIp = ip;
    socket.local = local;
    this._keepTrack(socket);
    socket.setNoDelay(true);
    socket.setTimeout(this.net && !local ? 15000 : 6000, () => { if (!socket.ready) socket.destroy(new Error('timed out')); });
    socket.once('secureConnect', () => { socket.ready = true; socket.setTimeout(0); });
    return socket;
  }

  // To someone there is a link with, the way that link goes.
  _connectTo(id) {
    const p = this.state.people[id];
    return this.links.get(id)?.socket.local ? this._connect(p.local.ip, p.local.port, true) : this._connect(p.ip, p.port);
  }

  _accepted(socket) {
    socket.on('error', () => {});
    socket.local = !!this.net && !/^(::ffff:)?127\./.test(socket.remoteAddress || '');
    this._keepTrack(socket);
    if (this.stopped) return;
    socket.setNoDelay(true);
    const id = peerIdOfSocket(socket);
    if (!id || (socket.local && !this._trusted(id))) return socket.destroy();
    if (id === this.me.id) { this._hello(socket); return readFrames(socket, (f) => this._twin(socket, f)); }
    let first = true;
    const idle = setTimeout(() => { if (first) socket.destroy(); }, 8000);
    readFrames(socket, (f) => {
      if (first) {
        first = false;
        clearTimeout(idle);
        if (f.t === 'get') { this._serve(id, socket, f); return true; }
        if (f.t === 'give') {
          const take = this.gives.get(f.token);
          if (!take || take.from !== id) { socket.destroy(); return true; }
          this.gives.delete(f.token);
          take.resolve({ socket, size: f.size });
          return true;
        }
        this._hello(socket);
      }
      return this._frame(id, socket, id, f);
    });
  }

  // Another device holds this very identity, and has proved it by connecting with its key: a
  // copied disk, or two accounts on one computer. One of the two takes a new identity.
  _twin(socket, f) {
    if (f.t === 'hello' && typeof f.boot === 'string' && this.boot > f.boot && !this.changing) {
      this.changing = true;
      this.stop();
      setTimeout(async () => {
        this._clear();
        await this.start(true);
        this.changing = false;
        this.emit('reset');
      }, 200);
    } else if (f.t === 'hello') {
      setTimeout(() => socket.destroy(), 1000);
    }
    return true;
  }

  _hello(socket) {
    writeFrame(socket, { t: 'hello', v: PROTOCOL, version: VERSION, name: this.state.name, host: this.host, platform: this.platform, boot: this.boot, port: socket.local ? this.localPort : this.port });
  }

  _frame(id, socket, initiator, f) {
    if (f.t === 'hello') return void this._welcome(id, socket, initiator, f);
    const link = this.links.get(id);
    if (!link || link.socket !== socket) return;
    link.seen = Date.now();
    try {
      this._handle(id, f);
    } catch (e) {
      console.error('bad frame from', id, f.t, e.message);
    }
  }

  _welcome(id, socket, initiator, f) {
    if (socket.local && !this._trusted(id)) return void socket.destroy(); // it may have changed since they connected
    if (f.v !== PROTOCOL) { this.others.set(id, { older: !(f.v > PROTOCOL), last: Date.now() }); return socket.destroy(); }
    const old = this.links.get(id);
    if (old && old.socket !== socket) {
      // Both sides may dial at once. Both keep the one started by the smaller id. One that has
      // gone quiet, though it says something every 5 s, was lost without our being told.
      // Of two that go different ways, both keep the one over Tailscale.
      const take = old.boot !== f.boot || Date.now() - old.seen > 7500 || (old.socket.local !== socket.local ? !socket.local : initiator <= old.initiator);
      if (!take) return socket.destroy();
      old.socket.destroy();
    }
    const fresh = !old || old.socket !== socket;
    this.links.set(id, { socket, boot: f.boot, initiator, seen: Date.now() });
    const at = this._addressOf(socket);
    const port = Number.isInteger(f.port) && f.port > 0 && f.port < 65536 ? f.port : BASE_PORT;
    const had = this.state.people[id];
    // A person's address is the one on Tailscale, which is also what ties their email to them.
    const ip = socket.local ? had.ip : at;
    this.heard.delete(id);
    this.heard.delete(`at-${ip}`);
    this.state.people[id] = {
      name: cleanName(f.name) || 'Someone', host: cleanName(f.host), platform: cleanName(f.platform), version: cleanName(f.version),
      ip, port: socket.local ? had.port : port, seen: Date.now(),
      // The email is from Tailscale, not from the other side.
      ...(this.net && { email: (!socket.local && this.net.who(ip)?.login) || had?.email || '', member: had?.member, local: socket.local ? { ip: at, port } : had?.local }),
    };
    if (this.net) this._members();
    this.store.save();
    if (fresh) {
      socket.on('close', () => {
        if (this.links.get(id)?.socket !== socket) return;
        this.links.delete(id);
        if (this.state.people[id]) this.state.people[id].seen = Date.now();
        this.store.save();
        this.emit('offline', id);
        this.emit('change');
      });
      // Former members too: they may have been away when they were removed or the group was deleted.
      for (const g of Object.values(this.state.groups)) if (g.members.includes(id) || g.former.includes(id)) this._tellGroup(id, g);
      this._tellApart(id); // they may have been away when it changed
      this._offerHistory(id);
      this.retry.clear();
      this._resumeFiles(id);
      this.emit('online', id, !!socket.local);
      this._pump();
    }
    if (this.state.removed[id] && this.wanted.delete(this.state.people[id].ip)) this.restorePerson(id);
    this.emit('change');
  }

  _tick() {
    const now = Date.now();
    for (const [, l] of this.links) {
      if (now - l.seen > LINK_DEAD_MS) l.socket.destroy();
      else writeFrame(l.socket, { t: 'ping' });
    }
    // Straight to the addresses someone added and the people seen lately, for networks that
    // carry connections but drop the packets devices announce themselves with.
    if (this.net) {
      this._members();
      this._reach();
    }
    this._redial(now);
    let changed = false;
    for (const [id, h] of this.heard) {
      if (now - h.last > 30000) { this.heard.delete(id); changed = true; }
    }
    for (const [id, o] of this.others) if (now - o.last > 60000) { this.others.delete(id); changed = true; }
    if (changed || this.heard.size || this.others.size) this.emit('change');
    this._pump();
  }

  _redial(now) {
    if (this.net) {
      if (!this.net.state.up) for (const [id, p] of Object.entries(this.state.people)) if (p.local && !this.links.has(id) && this._trusted(id) && now - p.seen < 864e5) this.dial(p.local.ip, p.local.port, true);
      return;
    }
    const linked = new Set([...this.links.keys()].map((id) => this.state.people[id]?.ip));
    for (const ip of this.state.settings.addresses || []) if (!linked.has(ip)) this.dial(ip, this.tcpPorts[0]);
    for (const [id, p] of Object.entries(this.state.people)) if (!this.links.has(id) && p.ip && now - p.seen < 864e5) this.dial(p.ip, p.port);
  }

  to(id, frame) {
    const l = this.links.get(id);
    return l ? writeFrame(l.socket, frame) : false;
  }

  // ---- rooms -------------------------------------------------------------------------

  // One of the two removed the other, so neither can write, call or send files to the other.
  _apart(id) { return !!(this.state.removed[id] || this.state.removedBy[id]); }

  canAccess(room, id) {
    if (room === EVERYONE) return true;
    if (typeof room !== 'string') return false;
    if (room.startsWith('d-')) {
      const [, a, b] = room.split('-');
      return isId(a) && isId(b) && a < b && room === `d-${a}-${b}` && (id === a || id === b)
        && !this._apart(a) && !this._apart(b);
    }
    const g = Object.hasOwn(this.state.groups, room) ? this.state.groups[room] : null;
    return !!g && !g.deleted && membersOf(g).includes(id);
  }

  _online(room) {
    return [...this.links.keys()].filter((id) => this.canAccess(room, id));
  }

  toRoom(room, frame) {
    if (!this.canAccess(room, this.me.id)) return;
    for (const id of this._online(room)) this.to(id, frame);
  }

  _tellGroup(to, g) { this.to(to, { t: 'group', g: { ...g, hidden: undefined, joined: undefined } }); }

  _tellAll(g) { for (const id of new Set([...g.members, ...g.former])) if (id !== this.me.id) this._tellGroup(id, g); }

  _signGroup(old, { id, name, members, deleted }) {
    const g = {
      id, rev: old ? old.rev + 1 : 1, name, members, names: members.map((m) => (m === this.me.id ? this.state.name : this.state.people[m]?.name || '')),
      former: old ? [...new Set([...old.former, ...old.members])].filter((m) => !members.includes(m)) : [],
      deleted: !!deleted, key: this.me.pub,
      // since: when each was added. gone: the version that last left each out, which tells
      // someone who has left whether being listed is news or their leaving is not yet known.
      since: Object.fromEntries(members.map((m) => [m, old?.members.includes(m) ? old.since?.[m] : Date.now()]).filter(([, t]) => t)),
      gone: { ...old?.gone, ...Object.fromEntries((old?.members || []).filter((m) => !members.includes(m)).map((m) => [m, old.rev + 1])) },
    };
    g.sig = this.me.sign(groupText(g));
    g.joined = old?.joined || Date.now();
    this.state.groups[id] = g;
    if (deleted) this._forget(id);
    this.store.save();
    this._tellAll(g);
    this.emit('change');
    return g;
  }

  _own(id) {
    const g = Object.hasOwn(this.state.groups, id) ? this.state.groups[id] : null;
    if (!g || g.deleted || ownerOf(id) !== this.me.id) throw new Error('Only the person who made this group can do that.');
    return g;
  }

  saveGroup({ id, name, members }) {
    const old = id ? this._own(id) : null;
    const g = this._signGroup(old, {
      id: id || `g-${this.me.id}-${crypto.randomBytes(8).toString('hex')}`, name: cleanName(name) || 'Group',
      members: [...new Set([this.me.id, ...members.filter(isId)])],
    });
    for (const m of g.members) if (this.links.has(m)) this._offerRoom(m, g.id);
    return g.id;
  }

  // Takes the group and its messages off every member's device, now or when they are next here.
  deleteGroup(id) { this._signGroup(this._own(id), { id, name: '', members: [], deleted: true }); }

  leaveGroup(id) {
    const g = this.state.groups[id];
    if (!g || !this.canAccess(id, this.me.id)) throw new Error('You are not in this group.');
    if (ownerOf(id) === this.me.id) throw new Error('You made this group, so delete it instead.');
    g.left = { ...g.left, [this.me.id]: { rev: g.rev, key: this.me.pub, sig: this.me.sign(leaveText(id, g.rev)) } };
    g.hidden = true;
    this._forget(id);
    this._tellAll(g);
    this.emit('change');
  }

  // Takes a conversation off this device only.
  removeRoom(room) {
    const g = Object.hasOwn(this.state.groups, room) ? this.state.groups[room] : null;
    if (g && this.canAccess(room, this.me.id)) throw new Error('Leave or delete the group instead.');
    if (g) g.hidden = true;
    this._forget(room);
    const other = room.startsWith('d-') ? room.split('-').slice(1).find((x) => x !== this.me.id) : null;
    // Someone who is away also leaves the list, until they are seen again.
    // Not from groups we share, whose members are shown by name.
    const shared = Object.values(this.state.groups).some((x) => !x.deleted && !x.hidden && x.members.includes(other));
    if (other && !this.links.has(other) && !shared && this.state.people[other]) {
      // On Tailscale what it said of them is kept, or the local network would not know them again.
      if (this.net) this.state.people[other].gone = true; else delete this.state.people[other];
    }
    this.store.save();
    this.emit('change');
  }

  // Puts someone in the list who is only heard of, or who left it with their chat.
  _list(id, name, seen) {
    const p = this.state.people[id];
    if (p && !p.gone) return false;
    if (p) delete p.gone; else this.state.people[id] = { name: cleanName(name) || 'Someone', host: '', platform: '', ip: '', port: 0, seen };
    return true;
  }

  // Each leaves the other's list and neither can write or call, until the one who removed the
  // other restores them. Both still see each other in groups and in Everyone.
  removePerson(id) {
    if (!isId(id) || id === this.me.id || !this.state.people[id]) throw new Error('This person is not in your list.');
    this._forget(dmRoom(this.me.id, id));
    this.state.removed[id] = 1;
    this.wanted.delete(this.state.people[id].ip);
    this.store.save();
    this._tellApart(id);
    this.emit('change');
  }

  restorePerson(id) {
    delete this.state.removed[id];
    this.store.save();
    this._tellApart(id); // first, or they would refuse the offer
    this._offerRoom(id, dmRoom(this.me.id, id));
    this.emit('change');
  }

  _tellApart(id) { this.to(id, { t: 'apart', on: !!this.state.removed[id] }); }

  _setApart(id, on) {
    if (on === !!this.state.removedBy[id]) return;
    const room = dmRoom(this.me.id, id);
    if (on) {
      this.state.removedBy[id] = 1;
      this.store.markRead(room, false); // nothing unread may be left in a conversation that cannot be opened
      clearTimeout(this.late.get(room)?.timer);
      this.late.delete(room);
    } else {
      delete this.state.removedBy[id];
      this._offerRoom(id, room);
    }
    this.store.save();
    this.emit('change');
  }

  _forget(room) {
    for (const { m } of this.store.byRoom.get(room) || []) if (m.file) this._dropFile(m.id);
    this.store.forget(room);
    this.store.save();
  }

  async _free() {
    const d = await fs.promises.statfs(this.dir).catch(() => null);
    return d ? d.bavail * d.bsize : Infinity;
  }

  _part(id) { return path.join(this.dir, 'files', `${id}.part`); }

  // Stops offering a file. A copy the app made for itself goes; anything in a person's folders stays.
  _dropFile(id) {
    const file = this.state.files[id];
    delete this.state.files[id];
    this.queue = this.queue.filter((x) => x !== id);
    if (this.transfers.get(id)?.state === 'waiting') this.transfers.delete(id);
    if (!this.transfers.has(id) && isMessageId(id)) fs.rm(this._part(id), { force: true }, () => {});
    if (file && path.resolve(file).startsWith(path.resolve(this.dir) + path.sep) && !Object.values(this.state.files).includes(file)
      && !path.resolve(file).startsWith(path.resolve(this.downloads) + path.sep)) fs.rm(file, { force: true }, () => {});
  }

  _group(from, g) {
    const owner = typeof g?.id === 'string' && ownerOf(g.id);
    if (!owner || !Array.isArray(g.members) || !Array.isArray(g.former) || g.members.length > 500 || g.former.length > 2000) return;
    if (![...g.members, ...g.former].every(isId) || !Number.isInteger(g.rev)) return;
    if (!Array.isArray(g.names) || g.names.length !== g.members.length || typeof g.name !== 'string' || g.name.length > 40) return;
    const old = Object.hasOwn(this.state.groups, g.id) ? this.state.groups[g.id] : null;
    if (!old && !g.members.includes(this.me.id)) return;
    let changed = false;
    if ((!old || g.rev > old.rev) && verify(owner, g.key, groupText(g), g.sig)) {
      const [since, gone] = [numbers(g.since), numbers(g.gone)];
      const left = Object.fromEntries(Object.entries(old?.left || {}).filter(([, l]) => l.rev >= g.rev));
      const leave = old?.left?.[this.me.id];
      if (leave && leave.rev < g.rev && g.members.includes(this.me.id) && !(gone[this.me.id] > leave.rev)) {
        // The owner changed the group before hearing that I had left: say it again for this version.
        left[this.me.id] = { rev: g.rev, key: this.me.pub, sig: this.me.sign(leaveText(g.id, g.rev)) };
      }
      const mine = g.members.includes(this.me.id) && !left[this.me.id];
      const stayed = old?.members.includes(this.me.id) && !leave;
      this.state.groups[g.id] = {
        id: g.id, rev: g.rev, name: g.name, members: g.members, names: g.names, former: g.former, deleted: !!g.deleted, key: g.key, sig: g.sig,
        since, gone, left, hidden: !mine,
        // What was written after I was added is news, though the group itself only reached me now.
        joined: stayed ? old.joined : Math.min(Date.now(), since[this.me.id] || (g.rev === 1 ? 0 : Date.now())),
      };
      g.members.forEach((id, i) => {
        if (id !== this.me.id) this._list(id, g.names[i], 0);
      });
      // Deleted, left or removed from: in each case the group goes from this device.
      if (g.deleted || !mine) this._forget(g.id);
      changed = true;
    }
    const now = this.state.groups[g.id];
    if (!now) return;
    for (const [id, l] of Object.entries(g.left || {}).slice(0, 500)) if (this._leave(now, id, l)) changed = true;
    if (!changed) return;
    this.store.save();
    const latest = this.state.groups[g.id];
    this._tellAll(latest);
    if (this.canAccess(g.id, this.me.id)) for (const id of membersOf(latest)) if (this.links.has(id)) this._offerRoom(id, g.id);
    this.emit('change');
  }

  _leave(g, id, l) {
    if (g.deleted || !isId(id) || !g.members.includes(id) || !Number.isInteger(l?.rev) || this.state.leaves[l.sig]) return false;
    if (g.left?.[id]?.rev >= l.rev || !verify(id, l.key, leaveText(g.id, l.rev), l.sig)) return false;
    if (ownerOf(g.id) === this.me.id) {
      this.state.leaves[l.sig] = 1; // once: the owner may add them back later
      this._signGroup(g, { id: g.id, name: g.name, members: g.members.filter((m) => m !== id) });
      return false;
    }
    if (l.rev < g.rev) return false;
    g.left = { ...g.left, [id]: { rev: l.rev, key: l.key, sig: l.sig } };
    return true;
  }

  // ---- messages ----------------------------------------------------------------------

  _post(room, kind, text, file) {
    if (!this.canAccess(room, this.me.id)) throw new Error('You are not in this conversation.');
    const n = crypto.randomBytes(16).toString('hex');
    const m = { id: messageId(this.me.id, n), n, room, from: this.me.id, name: this.state.name, ts: Date.now(), kind, text, key: this.me.pub };
    if (file) m.file = file;
    m.sig = this.me.sign(messageText(m));
    return m;
  }

  _publish(m) {
    const row = this.store.add(m, m.ts);
    this.emit('message', row);
    for (const id of this._online(m.room)) this.to(id, { t: 'msg', m });
    return row;
  }

  sendText(room, text) {
    text = String(text).trim();
    if (!text) return null;
    if (text.length > MAX_TEXT) throw new Error(`A message can be up to ${MAX_TEXT} characters. Send this as a file instead.`);
    return this._publish(this._post(room, 'text', text));
  }

  // Takes back one's own message on every device that has it.
  deleteMessage(id) {
    const row = this.store.byId.get(id);
    if (!row || row.m.from !== this.me.id) throw new Error('You can only delete your own messages.');
    this._publish(this._post(row.m.room, 'delete', id));
    this._dropFile(id);
    this.store.save();
  }

  logCall(room, video = false) { return this._publish(this._post(room, 'call', video ? 'video' : '')); }

  async sendFile(room, file, name = path.basename(file)) {
    const st = await fs.promises.stat(file);
    if (!st.isFile()) throw new Error(`${path.basename(file)} is a folder. Zip it first, then send the zip.`);
    const hash = await sha256(file);
    const m = this._post(room, 'file', '', { name, size: st.size, sha256: hash });
    this.state.files[m.id] = file;
    this.store.save();
    return this._publish(m);
  }

  async sendBytes(room, name, bytes) {
    const file = path.join(this.dir, 'files', `${Date.now()}-${safeFileName(name)}`);
    await fs.promises.writeFile(file, bytes);
    return this.sendFile(room, file, name);
  }

  _valid(m, via) {
    if (!m || !isMessageId(m.id) || !isId(m.from) || !KINDS.includes(m.kind)) return false;
    if (m.id[14] === '8' && (typeof m.n !== 'string' || m.id !== messageId(m.from, m.n))) return false;
    if (typeof m.text !== 'string' || m.text.length > MAX_TEXT || typeof m.name !== 'string' || !Number.isFinite(m.ts)) return false;
    if (!this.canAccess(m.room, this.me.id) || !this.canAccess(m.room, via)) return false;
    if (!this.canAccess(m.room, m.from) && !this.state.groups[m.room]?.former.includes(m.from)) return false;
    if ((m.kind === 'file') !== !!m.file) return false;
    if (m.file && (typeof m.file.name !== 'string' || !Number.isSafeInteger(m.file.size) || m.file.size < 0 || !/^[0-9a-f]{64}$/.test(m.file.sha256))) return false;
    return verify(m.from, m.key, messageText(m), m.sig);
  }

  _receive(via, m, live) {
    if (this.store.has(m?.id)) return this.to(via, { t: 'got', id: m.id });
    if (!this._valid(m, via)) return;
    const now = Date.now();
    // A computer with a wrong clock must not throw the conversation out of order.
    const at = live && Math.abs(now - m.ts) > MAX_SKEW ? now : Math.min(m.ts, now);
    // History handed to a newcomer is not news; a message that waited for us is.
    const fresh = m.from !== this.me.id && m.kind !== 'delete' && (live || (m.ts > this.state.since && m.ts >= (this.state.groups[m.room]?.joined || 0)));
    const row = this.store.add(m, at, fresh);
    if (m.kind === 'delete' && this.store.byId.get(m.text)?.m.from === m.from) this._dropFile(m.text);
    // The writer too, when it came through someone else.
    for (const id of new Set([via, m.from])) this.to(id, { t: 'got', id: m.id });
    if (m.from !== this.me.id && this._list(m.from, m.name, m.ts)) this.store.save();
    this.emit('message', row);
    if (this.store.hidden(row)) return;
    if (fresh) this._tell(m, live);
    if (m.file && m.file.size <= AUTO_DOWNLOAD && now - m.ts < AUTO_DOWNLOAD_AGE) this.download(m.id);
  }

  // One notice at once, then one for all that follows while more keeps coming, so that a busy
  // conversation is not a notice a message. What waited for us is told of together from the start.
  _tell(m, live) {
    const old = this.late.get(m.room);
    if (old) return void Object.assign(old, { count: old.count + 1, m });
    if (live) this.emit('news', m, 1);
    const next = { count: live ? 0 : 1, m };
    this.late.set(m.room, next);
    const later = () => {
      next.timer = setTimeout(() => {
        const count = Math.min(next.count, this.store.unread(m.room)); // some may have been read since
        if (this.late.get(m.room) !== next) return;
        if (!count) return void this.late.delete(m.room);
        next.count = 0;
        this.emit('news', next.m, count);
        later();
      }, 1500);
    };
    later();
  }

  // Each side says what it holds and is sent what it lacks. This is also how a message
  // written to someone who was away reaches them, from anyone who has it.
  _offerRoom(id, room) {
    this.to(id, { t: 'have', room, ids: this.store.known(room) });
    this._tellRead(id, room, this.store.recent(room)); // what was read here while they were away
  }

  _offerHistory(id) {
    this._offerRoom(id, dmRoom(this.me.id, id));
    for (const g of Object.keys(this.state.groups)) if (this.canAccess(g, id) && this.canAccess(g, this.me.id)) this._offerRoom(id, g);
    // Spread out, so that a newcomer is not sent the same history by the whole office at once.
    setTimeout(() => { if (!this.stopped) this._offerRoom(id, EVERYONE); }, Math.random() * 3000);
  }

  _handle(id, f) {
    switch (f.t) {
      case 'ping': return;
      case 'msg': return this._receive(id, f.m, true);
      case 'old': return this._receive(id, f.m, false);
      case 'got': return this._receipts(id, [f.id], false);
      case 'read': return Array.isArray(f.ids) ? this._receipts(id, f.ids, true) : undefined;
      case 'group': return this._group(id, f.g);
      case 'apart': return this._setApart(id, f.on === true);
      case 'have': {
        if (!Array.isArray(f.ids) || !this.canAccess(f.room, id) || !this.canAccess(f.room, this.me.id)) return;
        const theirs = new Set(f.ids);
        for (const r of this.store.recent(f.room)) if (!theirs.has(r.m.id) && !this.store.hidden(r)) this.to(id, { t: 'old', m: r.m });
        this._receipts(id, f.ids, false);
        return;
      }
      case 'call':
        if (this.canAccess(f.d?.room, id) && this.canAccess(f.d.room, this.me.id)) this.emit('signal', id, f.d);
        return;
      case 'fetch': return this._giveFile(id, f);
      case 'nofile': return this.gives.get(f.token)?.from === id && this.gives.get(f.token).reject(Object.assign(new Error('not there'), { final: f.gone === true }));
    }
  }

  _receipts(id, ids, read) {
    const rows = ids.map((x) => this.store.byId.get(x)).filter((r) => r && r.m.from === this.me.id && r.m.kind !== 'delete' && this.canAccess(r.m.room, id));
    const changed = this.store.receipts(rows, id, read);
    if (changed.length) this.emit('receipts', changed.map((r) => ({ id: r.m.id, got: [...r.got], read: [...r.read] })));
  }

  // ---- files -------------------------------------------------------------------------

  async _openFor(id, messageId, offset) {
    const row = this.store.byId.get(messageId);
    const file = this.state.files[messageId];
    if (!row || !row.m.file || !file || this.store.hidden(row) || !this.canAccess(row.m.room, id) || !Number.isSafeInteger(offset) || offset < 0) return null;
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st || st.size !== row.m.file.size || offset > st.size) return null;
    return { size: st.size, stream: fs.createReadStream(file, { start: offset }) };
  }

  async _serve(id, socket, { id: messageId, offset }) {
    const f = await this._openFor(id, messageId, offset);
    if (!f) { writeFrame(socket, { t: 'no' }); return socket.end(); }
    writeFrame(socket, { t: 'ok', size: f.size });
    await pipeline(f.stream, socket).catch(() => {});
  }

  // The other side could not reach us, so we open the connection and send the file down it.
  async _giveFile(id, { id: messageId, offset, token }) {
    const f = await this._openFor(id, messageId, offset);
    const p = this.state.people[id];
    if (!f || !p) { f?.stream.destroy(); return this.to(id, { t: 'nofile', token, gone: !f }); }
    const socket = this._connectTo(id);
    socket.on('error', () => { f.stream.destroy(); this.to(id, { t: 'nofile', token }); });
    socket.once('secureConnect', async () => {
      if (peerIdOfSocket(socket) !== id) return socket.destroy(new Error('someone else answered'));
      writeFrame(socket, { t: 'give', token, size: f.size });
      await pipeline(f.stream, socket).catch(() => {});
    });
  }

  _askFor(id, messageId, offset) {
    const direct = new Promise((resolve, reject) => {
      const socket = this._connectTo(id);
      let answered = false;
      socket.on('error', (e) => { if (!answered) reject(e); });
      socket.on('close', () => { if (!answered) reject(new Error('closed')); });
      socket.once('secureConnect', () => {
        if (peerIdOfSocket(socket) !== id) return socket.destroy(new Error('someone else answered'));
        writeFrame(socket, { t: 'get', id: messageId, offset });
        readFrames(socket, (f) => {
          answered = true;
          if (f.t === 'ok') resolve({ socket, size: f.size });
          else { socket.destroy(); reject(Object.assign(new Error('not there'), { final: true })); }
          return true;
        });
      });
    });
    return direct.catch((e) => {
      if (e.final) throw e;
      const token = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        this.gives.set(token, { from: id, resolve, reject });
        setTimeout(() => { if (this.gives.delete(token)) reject(new Error('timed out')); }, 15000).unref();
        if (!this.to(id, { t: 'fetch', id: messageId, offset, token })) reject(new Error('offline'));
      });
    });
  }

  fileState(messageId) {
    const t = this.transfers.get(messageId);
    if (t) return { state: t.state, got: t.got };
    const file = this.state.files[messageId];
    if (file) return { state: fs.existsSync(file) ? 'here' : 'gone' };
    return { state: 'remote' };
  }

  // Downloads that were waiting or cut off when the app last closed.
  _resumeFiles(id) {
    for (const [room, list] of this.store.byRoom) {
      if (!this.canAccess(room, id)) continue;
      for (const { m } of list) {
        if (m.file && m.from !== this.me.id && m.file.size <= AUTO_DOWNLOAD && Date.now() - m.ts < AUTO_DOWNLOAD_AGE && !this.state.files[m.id] && !this.dead.has(m.id)) this.download(m.id);
      }
    }
  }

  download(messageId, asked = false) {
    const row = this.store.byId.get(messageId);
    if (asked) { this.asked.add(messageId); this.dead.delete(messageId); this.retry.delete(messageId); }
    if (!row?.m.file || this.store.hidden(row) || this.transfers.has(messageId)) return;
    if (this.fileState(messageId).state === 'here') return;
    this.transfers.set(messageId, { state: 'waiting', got: 0 });
    this.queue.push(messageId);
    this.emit('file', messageId);
    this._pump();
  }

  // A file whose holders are all away stays in the queue and starts when one is back.
  _pump() {
    for (const messageId of [...this.queue]) {
      if ([...this.transfers.values()].filter((t) => t.state === 'loading').length >= PARALLEL_DOWNLOADS) return;
      const m = this.store.byId.get(messageId)?.m;
      if (!m) { this.queue.splice(this.queue.indexOf(messageId), 1); continue; }
      const holders = this._online(m.room).sort((a, b) => (b === m.from) - (a === m.from));
      if (!holders.length || this.retry.get(messageId)?.at > Date.now()) continue;
      this.queue.splice(this.queue.indexOf(messageId), 1);
      this._download(m, holders);
    }
  }

  async _download(m, holders) {
    const t = this.transfers.get(m.id);
    t.state = 'loading';
    this.emit('file', m.id);
    const part = this._part(m.id);
    let done = null;
    let gone = false; // the sender no longer has it, or not as it was
    for (const id of holders) {
      try {
        await this._pull(id, m, part, t);
        done = await this._keep(m, part);
        break;
      } catch (e) {
        if (e.code === 'ENOSPC') { t.error = 'disk'; break; }
        if (e.final && id === m.from) gone = true;
      }
    }
    this.transfers.delete(m.id);
    if (done && !this.store.has(m.id)) {
      // The conversation went while this was on its way; the file itself is safely in Downloads.
    } else if (done) {
      this.state.files[m.id] = done;
      this.retry.delete(m.id);
      this.store.save();
    } else if (!this.store.byId.has(m.id) || this.stopped) {
      if (!this.stopped) fs.rm(part, { force: true }, () => {});
    } else if (t.error === 'disk') {
      this.dead.add(m.id);
      this.emit('problem', `Not enough disk space for ${m.file.name}.`);
    } else if (!gone) {
      // Cut off, or nobody here has it yet. What came stays, and it goes on from there: after a
      // moment, each time a longer one, or as soon as somebody arrives.
      const wait = Math.min((this.retry.get(m.id)?.wait || 2500) * 2, 300000);
      this.retry.set(m.id, { at: Date.now() + wait, wait });
      this.transfers.set(m.id, { state: 'waiting', got: 0 });
      this.queue.push(m.id);
    } else {
      this.dead.add(m.id);
      if (this.asked.has(m.id)) this.emit('failed', m.id);
    }
    this.emit('file', m.id);
    // The queue may now hold a file nobody online has: it waits for the next arrival.
    if (this.queue.some((id) => id !== m.id)) setImmediate(() => { if (!this.stopped) this._pumpExcept(m.id); });
  }

  _pumpExcept(id) {
    const at = this.queue.indexOf(id);
    if (at >= 0) this.queue.splice(at, 1);
    this._pump();
    if (at >= 0) this.queue.push(id);
  }

  async _pull(id, m, part, t) {
    const offset = (await fs.promises.stat(part).catch(() => null))?.size || 0;
    const start = offset <= m.file.size ? offset : 0;
    if (start === m.file.size && start > 0) return;
    const { socket, size } = await this._askFor(id, m.id, start);
    if (size !== m.file.size) { socket.destroy(); throw Object.assign(new Error('size differs'), { final: true }); }
    // A full disk would stop the app itself from keeping messages, so some is always left.
    if (await this._free() < size - start + SPARE_DISK) { socket.destroy(); throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
    socket.setTimeout(30000, () => socket.destroy(new Error('stalled')));
    t.got = start;
    let told = 0;
    const count = new Transform({
      transform: (chunk, _e, cb) => {
        t.got += chunk.length;
        if (t.got > size) return cb(new Error('too many bytes'));
        if (Date.now() - told > 200) { told = Date.now(); this.emit('file', m.id); }
        cb(null, chunk);
      },
    });
    await pipeline(socket, count, fs.createWriteStream(part, { flags: start ? 'a' : 'w', mode: 0o600 })).catch(async (e) => {
      if (e.code === 'ENOSPC') await fs.promises.rm(part, { force: true });
      throw e;
    });
    if (t.got !== size) throw new Error('cut short');
  }

  async _keep(m, part) {
    if (await sha256(part) !== m.file.sha256) {
      await fs.promises.rm(part);
      throw Object.assign(new Error('contents differ'), { final: true });
    }
    await fs.promises.mkdir(this.downloads, { recursive: true });
    const { name, ext } = path.parse(safeFileName(m.file.name));
    for (let i = 0; ; i++) {
      const dest = path.join(this.downloads, i ? `${name} (${i})${ext}` : name + ext);
      try {
        // Neither overwrites. A link takes no more space, so a file needs its own size free, not
        // twice that; the copy is for when downloads is another disk or cannot link.
        await fs.promises.link(part, dest).catch((e) => {
          if (e.code === 'EEXIST') throw e;
          return fs.promises.copyFile(part, dest, fs.constants.COPYFILE_EXCL);
        });
      } catch (e) {
        if (e.code === 'EEXIST') continue;
        throw e;
      }
      await fs.promises.rm(part);
      return dest;
    }
  }

  // ---- what the window shows -----------------------------------------------------------

  setName(name) {
    this.state.name = cleanName(name);
    this.store.flush();
    for (const l of this.links.values()) this._hello(l.socket);
    this.emit('change');
  }

  // Returns the names of removed people this brought back at once. Only a device that answers at
  // the address now counts: one that is away may have lost it to someone else.
  async addAddress(ip) {
    if (this.net) return this._addEmail(ip);
    const back = [...this.links.keys()].filter((id) => this.state.removed[id] && this.state.people[id]?.ip === ip);
    back.forEach((id) => this.restorePerson(id));
    if (!back.length) this.wanted.add(ip);
    this.state.settings.addresses = [...new Set([...(this.state.settings.addresses || []), ip])];
    this.store.save();
    this.dials.clear();
    this.discovery?.greet(ip);
    for (const port of this.tcpPorts.slice(0, 2)) this.dial(ip, port);
    return back.map((id) => this.state.people[id].name);
  }

  // On Tailscale a person is looked for by the email they signed in with.
  _addEmail(email) {
    const is = (x) => (x || '').toLowerCase() === email.toLowerCase();
    const back = Object.keys(this.state.people).filter((id) => this.state.removed[id] && is(this.state.people[id].email));
    back.forEach((id) => this.restorePerson(id));
    const there = this.net.state.peers.filter((p) => is(p.login));
    if (!back.length && !there.length) throw new Error(`Nobody has signed in to this app as ${email} on your Tailscale network. Ask them to, or ask its admin to invite them.`);
    this.dials.clear();
    this._reach();
    if (!back.length && !there.some((p) => p.online)) throw new Error(`${email} is offline. They appear here once they open the app.`);
    return back.map((id) => this.state.people[id].name);
  }

  markRead(room) {
    const rows = this.store.markRead(room);
    for (const from of new Set(rows.map((r) => r.m.from))) this._tellRead(from, room, rows);
    return rows.length > 0;
  }

  // Tells the writer which of their messages were read here.
  _tellRead(id, room, rows) {
    const ids = rows.filter((r) => r.seen && r.m.from === id).map((r) => r.m.id);
    if (ids.length && this.canAccess(room, id)) this.to(id, { t: 'read', ids });
  }

  view() {
    const now = Date.now();
    // Tailscale takes a while to notice that a device has gone to sleep.
    const patience = this.net ? 180000 : 15000;
    const people = Object.entries(this.state.people).filter(([, p]) => !p.gone).map(([id, p]) => {
      const h = this.heard.get(id);
      return { id, ...p, near: !!this.links.get(id)?.socket.local, removed: !!this.state.removed[id], removedBy: !!this.state.removedBy[id], status: this.links.has(id) ? 'online' : h && now - h.since > patience ? 'blocked' : 'offline', room: dmRoom(this.me.id, id) };
    });
    for (const [id, h] of this.heard) {
      if (!this.state.people[id] && !this._apart(id) && now - h.since > patience) people.push({ id, name: h.name || h.ip, email: h.email, host: '', ip: h.ip, status: 'blocked', room: dmRoom(this.me.id, id) });
    }
    const rooms = {};
    for (const room of [EVERYONE, ...this.store.byRoom.keys(), ...Object.keys(this.state.groups)]) {
      const last = this.store.shown(room).at(-1);
      rooms[room] = { unread: this.store.unread(room), last: last ? this.row(last) : null };
    }
    const newest = people.map((p) => p.version).filter((v) => /^\d+\.\d+\.\d+$/.test(v || '')).reduce((a, b) => (isNewer(b, a) ? b : a), VERSION);
    return {
      me: { id: this.me.id, name: this.state.name, host: this.host }, port: this.port, people, rooms,
      groups: Object.values(this.state.groups).filter((g) => !g.deleted && !g.hidden).map((g) => ({
        id: g.id, name: cleanName(g.name) || 'Group', members: membersOf(g), mine: ownerOf(g.id) === this.me.id, active: this.canAccess(g.id, this.me.id),
      })),
      version: VERSION, newer: isNewer(newest, VERSION) ? newest : null, older: [...this.others.values()].filter((o) => o.older).length,
      tooNew: [...this.others.values()].some((o) => !o.older),
    };
  }

  row(r) {
    const { id, room, from, name, ts, kind, text, file } = r.m;
    return { id, room, from, name, ts, at: r.at, kind, text, got: [...r.got], read: [...r.read], file: file ? { name: file.name, size: file.size, ...this.fileState(id) } : null };
  }
}

module.exports = { Node, EVERYONE, dmRoom, safeFileName };
