// Who is using the app, and the node that runs for them. On the local network that is whoever
// holds the device. On Tailscale it is the account signed in to, and each account that is used
// on a device has its own conversations there.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Node } = require('./node');
const { Tailnet } = require('./tailnet');
const surface = require('./surface');
const product = require('../product');

const URL_FRESH = 5 * 60000;

// Emits 'node' with each node that starts, 'link' when the sign-in or connection changes, and
// 'reset' when the window must start over because someone else is using the app.
class Session extends EventEmitter {
  constructor({ dir, device, tailnet, ...rest }) {
    super();
    Object.assign(this, { dir, device, rest, node: null });
    this.turn = Promise.resolve();
    if (product.wan) {
      this.net = new Tailnet({ dir: path.join(dir, 'tailscale'), host: rest.host, ...tailnet });
      this.file = path.join(dir, 'account.json');
      try { this.account = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.account = {}; }
    }
  }

  async start() {
    if (!product.wan) return this._open(this.dir, this.device);
    this.net.on('state', (s) => this._heard(s));
    this.net.on('problem', (text) => console.error('tailscale:', text));
    const said = new Set();
    this.net.on('notice', (text) => { if (!said.has(text)) { said.add(text); this.emit('problem', `Tailscale: ${text}`); } });
    // Signed out while there was no connection: Tailscale is told once there is one.
    this.timer = setInterval(() => { if (this.account.out && ['Running', 'Stopped'].includes(this.net.state.state)) this.net.signOut(); }, 30000);
    // What was said before can be read, and written on, before there is a connection.
    if (this.account.login) await this._use(this.account);
    await this.net.start();
  }

  async _open(dir, device, name, login) {
    const node = new Node({ ...this.rest, dir, device, login, net: this.net || null });
    await node.start();
    if (name && !node.state.name) node.setName(name);
    this.node = node;
    node.on('reset', () => this.emit('reset'));
    this.emit('node', node);
  }

  _use({ login, name }) {
    const key = crypto.createHash('sha256').update(login).digest('hex').slice(0, 16);
    // The device and the account together are one person, so either may be shared.
    return this._open(path.join(this.dir, 'accounts', key), this.device && `${this.device} ${login}`, name?.includes('@') || !name ? login.split('@')[0] : name, login);
  }

  _keep(account) {
    this.account = account;
    const tmp = `${this.file}.new`;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(account), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  // One thing at a time: accounts must not change while one is being opened.
  _next(fn) { return (this.turn = this.turn.then(fn).catch((e) => { console.error('session', e); this.emit('problem', e.message); })); }

  _heard(s) {
    const answer = (s.asked || 0) >= (this.net.asked || 0); // else the page is from before the last request
    if (s.url && answer && s.url !== this.url) Object.assign(this, { url: s.url, urlAt: Date.now() });
    if (!s.url) this.url = null;
    if (this.account.out && s.state === 'NeedsLogin' && this.asked) this._keep({});
    if (this.account.out) {
      if (s.state === 'Running') this.net.signOut();
    } else if (s.state === 'Running' && s.login) {
      this._next(async () => {
        if (this.account.out || this.account.login === s.login && this.node) return;
        const before = this.node;
        this.node = null;
        before?.stop();
        this._keep({ login: s.login, name: s.name });
        await this._use(this.account);
        this.asked = false;
        this.emit('reset');
        this.emit('signed-in');
      });
    }
    this.emit('link');
  }

  // Returns the address of the page to sign in on.
  async signIn() {
    this.asked = true;
    if (this.account.out && this.net.state.state === 'NeedsLogin') this._keep({});
    if (this.account.out) this.net.signOut();
    if (!this.url || Date.now() - this.urlAt > URL_FRESH) {
      this.url = null;
      this.net.signIn();
      for (let i = 0; i < 100 && !this.url && !(this.net.state.state === 'Running' && !this.account.out); i++) await new Promise((r) => { setTimeout(r, 200); });
    }
    if (!this.url) {
      if (this.net.state.state === 'Running') return null;
      throw new Error('Tailscale could not be reached. Check your internet connection and try again.');
    }
    if (!/^https:\/\//.test(this.url) && !this.net.control) throw new Error('Tailscale gave a sign-in address that is not safe to open.');
    return this.url;
  }

  // The conversations stay on this device, for when the same account signs in again.
  signOut() {
    return this._next(async () => {
      this.asked = false;
      this._keep({ out: true });
      const before = this.node;
      this.node = null;
      before?.stop();
      this.net.signOut();
      this.emit('reset');
    });
  }

  // What the window needs to know before, or without, a node.
  link() {
    const about = { name: product.name, wan: product.wan, open: !!this.node };
    if (!product.wan) return about;
    const { state: now, up, tailnet = '', expires = 0 } = this.net.state;
    const state = now === 'Running' && this.node && !up ? 'Offline' : now;
    return { ...about, state, tailnet, expires, login: this.node ? this.account.login : '', deviceLogin: this.deviceLogin || '' };
  }

  // Every action goes to whichever node is running when it is asked for.
  actions() {
    const of = new WeakMap();
    const now = () => {
      if (!this.node) throw new Error('Sign in first.');
      if (!of.has(this.node)) of.set(this.node, surface.actions(this.node));
      return of.get(this.node);
    };
    const names = Object.keys(surface.actions({}));
    return {
      ...Object.fromEntries(names.map((n) => [n, (...a) => now()[n](...a)])),
      link: () => this.link(),
      ...(product.wan && { signIn: () => this.signIn(), signOut: () => this.signOut() }),
    };
  }

  stop() {
    clearInterval(this.timer);
    this.node?.stop();
    this.net?.stop();
  }
}

module.exports = { Session };
