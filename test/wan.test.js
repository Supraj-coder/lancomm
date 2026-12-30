process.env.COMM_PRODUCT = 'wan';
const { describe, it: test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Session } = require('../src/core/session');
const { dmRoom } = require('../src/core/node');
const { testnet } = require('./testnet');

// Each test has a Tailscale network of its own, so they run side by side.
const nets = new WeakMap();
function netOf(t) {
  if (!nets.has(t)) nets.set(t, testnet().then((tn) => { t.after(() => tn.stop()); return tn; }));
  return nets.get(t);
}

async function until(ok, what = ok, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await ok()) return; await new Promise((r) => { setTimeout(r, 50); }); }
  throw new Error(`never happened: ${what}`);
}

async function open(t, dir, device) {
  const tn = await netOf(t);
  const pids = [];
  const log = [];
  const s = new Session({
    dir, device, downloads: path.join(dir, 'downloads'), host: `Laptop ${device}`, platform: 'Linux',
    tailnet: { control: tn.control, launch: (cfg, ended) => { const stop = tn.launch({ ...cfg, debug: true, told: (d) => { log.push(String(d)); } }, ended); pids.push(stop); return stop; } },
  });
  Object.assign(s, { pids, resets: 0, asks: s.actions() });
  s.on('reset', () => { s.resets++; });
  const began = Date.now();
  s.on('link', () => log.push(`>> ${Date.now() - began} ms: ${s.net.state.state}, asked ${s.net.asked}, page ${s.url} for ${s.net.state.asked}, ${s.net.state.login || 'nobody'}\n`));
  s.log = () => log.join('').split('\n').slice(-120).join('\n');
  t.after(() => s.stop());
  await s.start();
  return s;
}
const made = [];
const folder = () => { made.push(fs.mkdtempSync(path.join(os.tmpdir(), 'wancomm-'))); return made.at(-1); };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
async function enter(s) {
  await until(() => s.net.state.state === 'NeedsLogin', 'asks to sign in');
  const url = await s.asks.signIn();
  assert.equal((await (await fetch(url)).text()).trim(), 'true');
  await until(() => s.node && s.net.state.state === 'Running', 'signed in').catch((e) => { throw new Error(`${e.message}, opened ${url}\n${s.log()}`); });
}
async function person(t, device) { const s = await open(t, folder(), device); await enter(s); return s; }
const sees = (a, b, how = 'online') => a.asks.view().people.some((p) => p.id === b.node.me.id && p.status === how);
const texts = (s, room) => s.asks.page(room).map((r) => r.text);
const dm = (a, b) => dmRoom(a.node.me.id, b.node.me.id);

describe('on Tailscale', { concurrency: 4 }, () => {

test('people who sign in find each other by themselves and can write, send files and make groups', async (t) => {
  const [a, b, c] = await Promise.all(['a', 'b', 'c'].map((d) => person(t, d)));
  const all = [a, b, c];
  await until(() => all.every((x) => all.every((y) => x === y || sees(x, y))), 'everyone sees everyone');
  const p = a.asks.view().people.find((x) => x.id === b.node.me.id);
  assert.equal(p.email, b.net.state.login); // vouched for by Tailscale
  assert.equal(p.name, b.net.state.name);
  assert.equal(p.ip, b.net.state.ip);
  assert.deepEqual(a.asks.link().login, a.net.state.login);

  a.asks.sendText(dm(a, b), 'hello from far away');
  await until(() => texts(b, dm(a, b)).includes('hello from far away'));
  b.asks.markRead(dm(a, b));
  await until(() => a.asks.page(dm(a, b))[0].read.length === 1, 'read receipt');

  const g = a.asks.saveGroup({ name: 'Team', members: [b.node.me.id, c.node.me.id] });
  await until(() => b.node.state.groups[g] && c.node.state.groups[g]);
  const big = path.join(a.dir, 'big.bin');
  const bytes = crypto.randomBytes(24 * 1024 * 1024);
  fs.writeFileSync(big, bytes);
  await a.asks.sendPaths(g, [big]);
  for (const x of [b, c]) {
    await until(() => x.asks.page(g).some((r) => r.file?.state === 'here'), 'the file arrives');
    assert.ok(fs.readFileSync(x.node.state.files[x.asks.page(g)[0].id]).equals(bytes));
  }

  // Someone removed comes back by their email.
  a.asks.removePerson(b.node.me.id);
  await until(() => b.asks.view().people.find((x) => x.id === a.node.me.id).removedBy);
  await assert.rejects(a.asks.addAddress('nobody@example.org'), /Nobody has signed in/);
  assert.equal((await a.asks.addAddress(b.net.state.login.toUpperCase())).length, 1);
  await until(() => !b.asks.view().people.find((x) => x.id === a.node.me.id).removedBy);
});

test('the connection comes back by itself when the part that keeps it stops', async (t) => {
  const [a, b] = await Promise.all(['d', 'e'].map((d) => person(t, d)));
  await until(() => sees(a, b) && sees(b, a));
  const me = a.net.state.ip;
  a.pids.at(-1)();
  await until(() => a.net.state.state !== 'Running');
  a.asks.sendText(dm(a, b), 'written while away');
  await until(() => a.net.state.state === 'Running' && a.net.state.ip === me);
  await until(() => texts(b, dm(a, b)).includes('written while away'));
  assert.equal(a.resets, 1); // only from signing in
});

test('without a connection the conversations are there, and what is written goes later', async (t) => {
  const dir = folder();
  const b = await person(t, 'g');
  let a = await open(t, dir, 'f');
  await enter(a);
  await until(() => sees(a, b));
  a.asks.sendText(dm(a, b), 'before');
  await until(() => texts(b, dm(a, b)).length === 1);
  const id = a.node.me.id;
  a.stop();
  await until(() => sees(b, a, 'offline'), 'seen to be away');

  // Started again: known at once, before any connection.
  a = await open(t, dir, 'f');
  assert.equal(a.node.me.id, id);
  assert.deepEqual(texts(a, dm(a, b)), ['before']);
  a.asks.sendText(dm(a, b), 'after');
  await until(() => texts(b, dm(a, b)).includes('after'));
  assert.equal(a.resets, 0);
});

test('signing out leaves, and each account on a device has its own conversations', async (t) => {
  const b = await person(t, 'i');
  const a = await person(t, 'h');
  await until(() => sees(a, b) && sees(b, a));
  const [first, login] = [a.node.me.id, a.net.state.login];
  const room = dm(a, b);
  a.asks.sendText(room, 'only for the first');
  await until(() => texts(b, room).length === 1);

  await a.asks.signOut();
  assert.equal(a.asks.link().open, false);
  assert.throws(() => a.asks.view(), /Sign in first/);
  await until(() => b.asks.view().people.find((p) => p.id === first).status !== 'online');
  await until(() => a.net.state.state === 'NeedsLogin');

  await enter(a);
  assert.notEqual(a.net.state.login, login);
  assert.notEqual(a.node.me.id, first);
  assert.deepEqual(a.asks.page(room), []);
  await until(() => sees(b, a), 'the second person is seen');

  // The first account again: its conversations are back.
  await (await netOf(t)).get(`/as?ip=${a.net.state.ip}&user=${/user-(\d+)@/.exec(login)[1]}`);
  await until(() => a.node?.me.id === first);
  assert.deepEqual(texts(a, room), ['only for the first']);
});

test('signing out holds even when it could not be told to Tailscale', async (t) => {
  const dir = folder();
  let a = await open(t, dir, 'j');
  await enter(a);
  a.stop();
  fs.writeFileSync(path.join(dir, 'account.json'), '{"out":true}');
  a = await open(t, dir, 'j');
  await until(() => a.net.state.state === 'NeedsLogin', 'signed out as soon as it can be');
  assert.equal(a.node, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'account.json'), 'utf8')).out, true);
});

test('nothing else on the computer can use the line to Tailscale', async (t) => {
  const a = await person(t, 'k');
  const talk = (port, text) => new Promise((resolve) => {
    let got = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    s.on('data', (d) => { got += d; }).on('close', () => resolve(got)).on('error', () => {});
  });
  const hub = a.net.server.address().port;
  assert.equal(await talk(hub, `{"k":"in","ip":"100.64.0.1","secret":"${'0'.repeat(48)}"}\n`), '');
  assert.equal(await talk(hub, 'GET / HTTP/1.1\r\n\r\n'), '');
  assert.equal(await talk(a.net.ready.dial, `{"ip":"100.64.0.1","port":47800,"secret":""}\n`), '');
  // Nor can the app itself be led to an address that is not another copy.
  assert.equal(await talk(a.net.ready.dial, `{"ip":"127.0.0.1","port":${hub},"secret":"${a.net.secret}"}\n`), '');
});

test('when Tailscale wants a new sign-in the conversations stay, and one sign-in is enough', async (t) => {
  const a = await person(t, 'l');
  a.asks.sendText('everyone', 'kept');
  const id = a.node.me.id;
  await (await netOf(t)).get(`/expire?ip=${a.net.state.ip}`);
  await until(() => a.net.state.state === 'NeedsLogin');
  assert.deepEqual(texts(a, 'everyone'), ['kept']);
  assert.equal(a.asks.link().open, true);
  await (await fetch(await a.asks.signIn())).text();
  await until(() => a.net.state.state === 'Running');
  assert.ok(id && a.node);
});

test('when this device has no way out, that is said, and nobody else is blamed for it', async (t) => {
  const [a, b] = await Promise.all(['m', 'n'].map((d) => person(t, d)));
  await until(() => sees(a, b));
  assert.equal(a.asks.link().state, 'Running');
  (await netOf(t)).stop();
  b.stop();
  await until(() => a.asks.link().state === 'Offline', 'the loss is noticed');
  await until(() => sees(a, b, 'offline'), 'they are away', 40000);
  a.node.heard.clear();
  a.node._reach();
  assert.equal(a.node.heard.size, 0);
  assert.equal(a.resets, 1);
});

});
