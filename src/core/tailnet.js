// The app's own place on its owner's Tailscale network, kept by the program in wan/. This is
// the other side of the line to it. See wan/link/link.go for what goes over it.
const net = require('node:net');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const PORT = 47800;

// Reads one line and leaves the rest on the socket.
function firstLine(socket, max = 4096) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const done = (e, line) => {
      clearTimeout(timer);
      socket.off('data', data).off('close', closed);
      socket.pause();
      if (e) { socket.destroy(); reject(e); } else resolve(line);
    };
    const closed = () => done(new Error('closed'));
    const timer = setTimeout(() => done(new Error('timed out')), 25000);
    const data = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const at = buf.indexOf(10);
      if (at < 0) { if (buf.length > max) done(new Error('line too long')); return; }
      const rest = buf.subarray(at + 1);
      done(null, buf.subarray(0, at).toString());
      if (rest.length) socket.unshift(rest);
    };
    socket.on('data', data).on('close', closed);
  });
}

const same = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

class Tailnet extends EventEmitter {
  // launch(settings, ended) starts the program, or on Android the library; it calls ended when
  // that stops, and returns a way to stop it.
  constructor({ dir, host, control = '', launch }) {
    super();
    Object.assign(this, { dir, host, control, launch });
    this.secret = crypto.randomBytes(24).toString('hex');
    this.state = { state: 'Starting', peers: [] };
    this.from = new Map(); // local port of a connection made to us -> the address it came from
    this.port = PORT;
    this.wait = 1000;
    this.onconnection = null; // (socket) => void, once somebody wants them
  }

  async start() {
    this.server = net.createServer((s) => this._arrived(s));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    this._launch();
  }

  _launch() {
    if (this.stopped) return;
    const settings = { hub: `127.0.0.1:${this.server.address().port}`, secret: this.secret, dir: this.dir, host: this.host, control: this.control, net: this.net, debug: !!process.env.WAN_DEBUG };
    this.asked = 0; // sign-in requests made to this run of it
    let over = false;
    this.ended = () => {
      if (over) return;
      over = true;
      this.control_?.destroy();
      this._set({ state: 'Starting', peers: [] });
      this.ready = null;
      if (!this.stopped) this.again = setTimeout(() => this._launch(), this.wait = Math.min(this.wait * 2, 60000));
    };
    this.end = this.launch(settings, this.ended);
  }

  async _arrived(socket) {
    socket.on('error', () => {});
    let first;
    try { first = JSON.parse(await firstLine(socket)); } catch { return socket.destroy(); }
    if (!first || !same(first.secret, this.secret)) return socket.destroy();
    if (first.k === 'control') return this._listen(socket);
    if (first.k !== 'in' || !this.onconnection || !net.isIPv4(first.ip)) return socket.destroy();
    socket.write('ok\n');
    const at = socket.remotePort;
    this.from.set(at, first.ip);
    socket.on('close', () => this.from.delete(at));
    this.onconnection(socket);
  }

  _listen(socket) {
    this.control_ = socket;
    const { ended } = this;
    socket.on('close', () => ended()); // a library cannot say so itself
    if (this.net) this._say({ t: 'net', net: this.net }); // it may have changed since the start
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const m = JSON.parse(line);
        if (m.t === 'ready') { this.ready = m; this.wait = 1000; this.emit('ready'); }
        else if (m.t === 'state') this._set(m);
        else if (m.t === 'notice') this.emit('notice', m.text);
        else if (m.t === 'failed' || m.t === 'problem') this.emit('problem', m.error);
      }
    });
    socket.resume();
  }

  _set(s) {
    this.state = s;
    this.emit('state', s);
  }

  _say(m) { if (this.control_ && !this.control_.destroyed) this.control_.write(`${JSON.stringify(m)}\n`); }

  signIn() { this._say({ t: 'login', asked: this.asked += 1 }); }
  signOut() { this._say({ t: 'logout' }); }
  setNet(n) { this.net = n; this._say({ t: 'net', net: n }); }

  // The address at the other end, and who Tailscale says is signed in there.
  addressOf(socket) { return this.from.get(socket.remotePort) || ''; }
  who(ip) { return this.state.peers.find((p) => p.ip === ip) || null; }

  // A plain connection to another copy. When it cannot be made it just closes.
  connect(ip, port) {
    const socket = net.connect(this.ready?.dial || 1, '127.0.0.1');
    socket.write(`${JSON.stringify({ secret: this.secret, ip, port })}\n`);
    return socket;
  }

  // How a call reaches the others: only through the relay on this device, whose far side is on
  // the Tailscale network.
  ice() {
    if (!this.ready) return null;
    return { iceServers: [{ urls: ['udp', 'tcp'].map((t) => `turn:127.0.0.1:${this.ready.relay}?transport=${t}`), username: 'app', credential: this.secret }], iceTransportPolicy: 'relay' };
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.again);
    this.control_?.destroy();
    this.end?.();
    this.server?.close();
  }
}

module.exports = { Tailnet, PORT };
