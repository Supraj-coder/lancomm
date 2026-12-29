const { describe, it: test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Node, dmRoom, safeFileName } = require('../src/core/node');
const { subnet } = require('../src/core/discovery');

const until = async (what, ms = 8000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const folders = [];
process.on('exit', () => folders.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function folder() {
  folders.push(fs.mkdtempSync(path.join(os.tmpdir(), 'lancomm-')));
  return folders.at(-1);
}

async function person(t, name, opts = {}) {
  const dir = opts.dir || folder();
  const n = new Node({ dir, downloads: path.join(dir, 'dl'), host: `${name}-pc`, platform: 'test', tcpPorts: [0], discovery: false, ...opts });
  await n.start();
  n.setName(name);
  n.news = [];
  n.on('news', (m, count) => n.news.push([m.text, count]));
  t.after(() => { if (!n.stopped) n.stop(); });
  return n;
}
const link = async (a, b) => {
  // The app pauses a moment before dialling an address again; tests do not wait for it.
  a.dials.clear();
  a.dial('127.0.0.1', b.port);
  await until(() => a.links.has(b.me.id) && b.links.has(a.me.id));
};
const texts = (n, room) => (n.store.byRoom.get(room) || []).map((r) => r.m.text);

describe('LANComm', { concurrency: true }, () => {
test('a direct message arrives, is marked delivered and is seen by nobody else', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c); await link(b, c);
  const room = dmRoom(a.me.id, b.me.id);
  const row = a.sendText(room, 'hello');
  await until(() => row.got.size);
  assert.deepEqual(texts(b, room), ['hello']);
  assert.deepEqual(texts(c, room), []);
  assert.throws(() => c.sendText(room, 'let me in'));
});

test('both dialling at once leaves one working link', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  a.dial('127.0.0.1', b.port); b.dial('127.0.0.1', a.port);
  await until(() => a.links.has(b.me.id) && b.links.has(a.me.id));
  await new Promise((r) => setTimeout(r, 400));
  const row = a.sendText(dmRoom(a.me.id, b.me.id), 'still here');
  await until(() => row.got.size);
});

test('a message to someone away arrives later, after a restart of the sender', async (t) => {
  const dir = folder();
  let a = await person(t, 'A', { dir });
  const b = await person(t, 'B');
  const room = dmRoom(a.me.id, b.me.id);
  a.sendText(room, 'for later');
  a.stop();
  a = await person(t, 'A', { dir });
  await link(a, b);
  await until(() => texts(b, room).length === 1);
  await until(() => a.store.byRoom.get(room)[0].got.size);
});

test('a post to everyone reaches a latecomer through someone else, file included', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b);
  a.sendText('everyone', 'lunch at one');
  const src = path.join(a.dir, 'menu.bin');
  const bytes = crypto.randomBytes(3_000_000);
  fs.writeFileSync(src, bytes);
  const { m } = await a.sendFile('everyone', src);
  await until(() => b.fileState(m.id).state === 'here');
  a.stop();
  await link(b, c);
  await until(() => texts(c, 'everyone').includes('lunch at one') && c.fileState(m.id).state === 'here');
  assert.ok(fs.readFileSync(c.state.files[m.id]).equals(bytes));
  assert.equal(c.state.people[a.me.id].name, 'A');
});

test('a file still arrives when the receiver cannot reach the sender', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  b.state.people[a.me.id].port = 1; // as if A's firewall refused B
  await a.sendBytes(dmRoom(a.me.id, b.me.id), 'x.txt', Buffer.from('contents'));
  await until(() => fs.existsSync(path.join(b.downloads, 'x.txt')));
  await a.sendBytes(dmRoom(a.me.id, b.me.id), 'x.txt', Buffer.from('second'));
  await until(() => fs.existsSync(path.join(b.downloads, 'x (1).txt')) || fs.readdirSync(b.downloads).length === 2);
});

test('an interrupted download carries on, and wrong contents are refused', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  const src = path.join(a.dir, 'big.bin');
  const bytes = crypto.randomBytes(1_000_000);
  fs.writeFileSync(src, bytes);
  const { m } = await a.sendFile(dmRoom(a.me.id, b.me.id), src);
  fs.writeFileSync(path.join(b.dir, 'files', `${m.id}.part`), bytes.subarray(0, 400_000));
  await link(a, b);
  await until(() => b.fileState(m.id).state === 'here');
  assert.ok(fs.readFileSync(b.state.files[m.id]).equals(bytes));

  const { m: m2 } = await a.sendBytes('everyone', 'y.bin', Buffer.from('aaaa')).then((r) => { fs.writeFileSync(a.state.files[r.m.id], 'bbbb'); return r; });
  await until(() => b.dead.has(m2.id) || b.fileState(m2.id).state === 'here');
  if (!b.dead.has(m2.id)) assert.equal(fs.readFileSync(b.state.files[m2.id], 'utf8'), 'aaaa');
});

test('groups: members only, and a removed member gets nothing more', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c); await link(b, c);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id, c.me.id] });
  await until(() => b.state.groups[g] && c.state.groups[g]);
  b.sendText(g, 'one');
  await until(() => texts(a, g).length === 1 && texts(c, g).length === 1);
  a.saveGroup({ id: g, name: 'Team', members: [b.me.id] });
  await until(() => c.state.groups[g].rev === 2 && b.state.groups[g].rev === 2);
  b.sendText(g, 'two');
  await until(() => texts(a, g).length === 2);
  assert.deepEqual(texts(c, g), []);
  assert.equal(c.view().groups.length, 0);
  assert.throws(() => c.sendText(g, 'three'));
  assert.throws(() => b.saveGroup({ id: g, name: 'Mine', members: [] }));
});

test('the same device is the same person after a reinstall', async (t) => {
  const b = await person(t, 'B');
  const first = await person(t, 'A', { device: 'pc-1' });
  const id = first.me.id;
  await link(first, b);
  const room = dmRoom(id, b.me.id);
  first.sendText(room, 'before');
  await until(() => texts(b, room).length === 1);
  first.stop();
  await until(() => !b.links.has(id));
  const again = await person(t, 'A', { device: 'pc-1' }); // a new, empty folder
  assert.equal(again.me.id, id);
  await link(again, b);
  assert.equal(Object.keys(b.state.people).length, 1);
  await until(() => texts(again, room).includes('before'));
  const other = await person(t, 'C', { device: 'pc-2' });
  assert.notEqual(other.me.id, id);
});

test('two devices with one identity: one of them takes a new one', async (t) => {
  const udpPort = 40000 + Math.floor(Math.random() * 9000);
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n, { device: 'copied-disk', discovery: true, sweep: false, udpPort })));
  assert.equal(a.me.id, b.me.id);
  await until(() => a.me.id !== b.me.id && a.links.has(b.me.id) && b.links.has(a.me.id), 20000);
  assert.deepEqual([a.state.name, b.state.name], ['A', 'B']);
});

test('data from the first version is put aside and the name kept', async (t) => {
  const dir = folder();
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({ key: 'x', cert: 'y' }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ name: 'Old name', people: { x: {} }, settings: {} }));
  const n = new Node({ dir, downloads: dir, host: 'h', platform: 't', tcpPorts: [0], discovery: false, device: 'pc-3' });
  await n.start();
  t.after(() => { n.stop(); });
  assert.equal(n.state.name, 'Old name');
  assert.deepEqual(n.state.people, {});
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('earlier-')));
});

test('a deleted group goes from every member, even one who was away', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c); await link(b, c);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id, c.me.id] });
  await until(() => b.state.groups[g] && c.state.groups[g]);
  a.sendText(g, 'hello team');
  await until(() => texts(b, g).length && texts(c, g).length);
  assert.throws(() => b.deleteGroup(g));
  for (const x of [a, b]) x.links.get(c.me.id).socket.destroy();
  await until(() => !a.links.has(c.me.id) && !b.links.has(c.me.id) && !c.links.size);
  a.deleteGroup(g);
  assert.equal(a.view().groups.length, 0);
  await until(() => b.view().groups.length === 0);
  assert.equal(c.view().groups.length, 1);
  await link(b, c); // the owner is not needed for the news to arrive
  await until(() => c.view().groups.length === 0);
  assert.deepEqual([a, b, c].map((x) => texts(x, g).length), [0, 0, 0]);
  assert.throws(() => c.sendText(g, 'anyone?'));
  await link(a, c);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.view().groups.length + c.view().groups.length, 0, 'and it does not come back');
});

test('leaving a group, and being added back', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(b, c); // the owner and C never meet directly
  await link(a, c);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id, c.me.id] });
  await until(() => b.state.groups[g] && c.state.groups[g]);
  assert.throws(() => a.leaveGroup(g));
  a.links.get(c.me.id).socket.destroy();
  await until(() => !c.links.has(a.me.id));
  c.leaveGroup(g);
  assert.equal(c.view().groups.length, 0);
  await until(() => !a.view().groups[0].members.includes(c.me.id) && !b.view().groups[0].members.includes(c.me.id));
  a.sendText(g, 'without C');
  await until(() => texts(b, g).length === 1);
  await link(a, c);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(c.view().groups.length, 0);
  assert.deepEqual(texts(c, g), []);
  a.saveGroup({ id: g, name: 'Team', members: [b.me.id, c.me.id] });
  await until(() => c.view().groups.length === 1);
  c.sendText(g, 'back');
  await until(() => texts(a, g).includes('back'));
});

test('someone removed while away learns of it', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id] });
  await until(() => b.state.groups[g]);
  a.links.get(b.me.id).socket.destroy();
  await until(() => !a.links.size && !b.links.size);
  a.saveGroup({ id: g, name: 'Team', members: [] });
  await link(a, b);
  await until(() => b.view().groups.length === 0);
  a.saveGroup({ id: g, name: 'Team', members: [b.me.id] });
  await until(() => b.view().groups.length === 1);
});

test('a deleted chat stays deleted here and is kept by the other person', async (t) => {
  const dir = folder();
  let a = await person(t, 'A', { dir });
  const b = await person(t, 'B');
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  b.sendText(room, 'one');
  await until(() => texts(a, room).length === 1);
  a.removeRoom(room);
  assert.equal(a.view().people.length, 1, 'someone online stays listed');
  a.stop();
  a = await person(t, 'A', { dir });
  await link(a, b);
  b.sendText(room, 'two');
  await until(() => texts(a, room).includes('two'));
  assert.deepEqual(texts(a, room), ['two']);
  assert.deepEqual(texts(b, room), ['one', 'two']);
  b.stop();
  await until(() => !a.links.size);
  a.removeRoom(room);
  assert.equal(a.view().people.length, 0, 'someone away leaves the list');
});

test('removing someone parts both until the one who did it restores them; shared rooms stay', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  b.sendText(room, 'one');
  a.sendText(room, 'unread');
  await until(() => texts(a, room).length === 2 && texts(b, room).length === 2);
  a.news.length = 0;
  a.removePerson(b.me.id);
  await until(() => b.view().people[0].removedBy);
  assert.equal(b.view().rooms[room].unread, 0);
  assert.equal(a.view().people[0].removed, true);
  const calls = [];
  for (const n of [a, b]) n.on('signal', (from, d) => calls.push(d));
  for (const [n, to] of [[a, b], [b, a]]) {
    assert.throws(() => n.sendText(room, 'x'));
    n.to(to.me.id, { t: 'call', d: { room, k: 'in' } });
  }
  b.restorePerson(a.me.id); // not theirs to undo
  b.sendText('everyone', 'hi all');
  await until(() => texts(a, 'everyone').length === 1);
  a.sendText('everyone', 'hello');
  await until(() => texts(b, 'everyone').length === 2);
  assert.deepEqual([calls, a.news, b.view().people[0].removedBy], [[], [['hi all', 1]], true]);
  a.restorePerson(b.me.id);
  await until(() => !b.view().people[0].removedBy);
  b.sendText(room, 'two');
  await until(() => texts(a, room).includes('two'));
  assert.deepEqual([texts(a, room), texts(b, room)], [['two'], ['one', 'unread', 'two']]);
});

test('someone away learns of being removed and restored when next here', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const cut = async () => {
    a.links.get(b.me.id).socket.destroy();
    await until(() => !a.links.size && !b.links.size);
  };
  await cut();
  a.removePerson(b.me.id);
  await link(a, b);
  await until(() => b.view().people[0].removedBy);
  await cut();
  a.restorePerson(b.me.id);
  await link(a, b);
  await until(() => !b.view().people[0].removedBy);
  a.sendText(dmRoom(a.me.id, b.me.id), 'back');
  await until(() => texts(b, dmRoom(a.me.id, b.me.id)).length === 1);
});

test('adding the address of someone removed restores them, now or when they answer there', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  a.removePerson(b.me.id);
  await until(() => b.view().people[0].removedBy);
  await b.addAddress('127.0.0.1');
  assert.equal(b.view().people[0].removedBy, true, 'the one removed cannot undo it');
  assert.deepEqual(await a.addAddress('127.0.0.1'), ['B']);
  await until(() => !b.view().people[0].removedBy);
  a.removePerson(b.me.id);
  a.links.get(b.me.id).socket.destroy();
  await until(() => !a.links.size && !b.links.size);
  assert.deepEqual(await a.addAddress('127.0.0.1'), []);
  assert.equal(a.view().people[0].removed, true);
  await link(a, b);
  await until(() => !a.view().people[0].removed && !b.view().people[0].removedBy);
  a.removePerson(b.me.id);
  a.links.get(b.me.id).socket.destroy();
  await until(() => !a.links.size && !b.links.size);
  await link(a, b);
  assert.equal(a.view().people[0].removed, true, 'an address added earlier does not undo a later removal');
});

test('the writer learns who received and who read, also after being away and after a restart', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id, c.me.id] });
  await until(() => b.view().groups.length && c.view().groups.length);
  const row = a.sendText(g, 'hello');
  await until(() => row.got.size === 2);
  assert.equal(row.read.size, 0, 'received is not read');
  b.markRead(g);
  await until(() => row.read.size === 1);
  assert.deepEqual([...row.read], [b.me.id]);
  a.links.get(c.me.id).socket.destroy();
  await until(() => !a.links.has(c.me.id) && !c.links.has(a.me.id));
  c.markRead(g);
  await link(a, c);
  await until(() => row.read.size === 2);
  // Nobody can say it for someone else, or about a message that is not mine.
  const dm = dmRoom(a.me.id, b.me.id);
  const secret = a.sendText(dm, 'just us');
  await until(() => secret.got.size === 1);
  c.to(a.me.id, { t: 'read', ids: [secret.m.id, 'nonsense', null] });
  c.sendText('everyone', 'done');
  await until(() => texts(a, 'everyone').length === 1);
  assert.equal(secret.read.size, 0);
  a.stop();
  const again = await person(t, 'A', { dir: path.dirname(a.store.logFile) });
  const kept = again.store.byId.get(row.m.id);
  assert.deepEqual([kept.got.size, kept.read.size, again.store.byId.get(secret.m.id).read.size], [2, 2, 0]);
});

const unlink = async (a, b) => {
  a.links.get(b.me.id).socket.destroy();
  await until(() => !a.links.has(b.me.id) && !b.links.has(a.me.id));
};

test('receipts: the reader restarts before the writer is back', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  const [one, two] = [a.sendText(room, 'one'), a.sendText(room, 'two')];
  await until(() => two.got.size);
  await unlink(a, b);
  b.markRead(room);
  b.stop();
  // Twice: the log is rewritten at each start.
  (await person(t, 'B', { dir: path.dirname(b.store.logFile) })).stop();
  const again = await person(t, 'B', { dir: path.dirname(b.store.logFile) });
  await link(a, again);
  await until(() => one.read.size && two.read.size);
});

test('receipts: a message passed on by a third person', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b);
  const row = a.sendText('everyone', 'hello');
  await until(() => row.got.size === 1);
  await unlink(a, b);
  await link(b, c);
  await until(() => texts(c, 'everyone').length === 1);
  c.markRead('everyone');
  assert.equal(row.got.size, 1);
  await link(a, c);
  // Whoever joined later was shown it as history, so it is received; read only if it was unread there.
  await until(() => row.got.has(c.me.id));
  if (c.store.byId.get(row.m.id).seen) await until(() => row.read.has(c.me.id));
  else assert.equal(row.read.size, 0);
});

test('receipts: someone who left the group, and one who joins later', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id] });
  await until(() => b.view().groups.length);
  const row = a.sendText(g, 'hello');
  await until(() => row.got.size === 1);
  b.leaveGroup(g);
  await until(() => a.view().groups[0].members.length === 1);
  b.to(a.me.id, { t: 'read', ids: [row.m.id] });
  a.saveGroup({ id: g, name: 'Team', members: [c.me.id] });
  await until(() => row.got.has(c.me.id));
  assert.equal(row.read.size, 0, 'neither has read it');
  const next = a.sendText(g, 'welcome');
  await until(() => next.got.has(c.me.id));
  c.markRead(g);
  await until(() => next.read.has(c.me.id));
  assert.equal(next.got.has(b.me.id), false);
});

test('receipts: read before a removal is reported once restored', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  const row = a.sendText(room, 'hello');
  await until(() => row.got.size);
  await unlink(a, b);
  b.markRead(room);
  b.removePerson(a.me.id);
  await link(a, b);
  await until(() => a.view().people[0].removedBy);
  assert.equal(row.read.size, 0);
  b.restorePerson(a.me.id);
  await until(() => !a.view().people[0].removedBy);
  // B's removal took the chat off B's device, so only what was known before can be told.
  const back = a.sendText(room, 'again');
  await until(() => back.got.size);
  b.markRead(room);
  await until(() => back.read.size);
});

test('receipts: only for a message of mine, told by someone it was sent to', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c); await link(b, c);
  const theirs = b.sendText('everyone', 'from b');
  await until(() => a.store.has(theirs.m.id));
  const g = a.saveGroup({ name: 'Two', members: [b.me.id] });
  const row = a.sendText(g, 'private');
  await until(() => row.got.size);
  for (const ids of [[theirs.m.id, row.m.id], 'x', null, [{}], [['a']]]) c.to(a.me.id, { t: 'read', ids });
  c.to(a.me.id, { t: 'got', id: row.m.id });
  c.to(a.me.id, { t: 'got' });
  c.sendText('everyone', 'done');
  await until(() => texts(a, 'everyone').includes('done'));
  assert.deepEqual([[...row.got], row.read.size, a.store.byId.get(theirs.m.id).read.size], [[b.me.id], 0, 0]);
});

test('what 1.1.0 kept is read as it was meant', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  const row = a.sendText(room, 'old');
  const all = a.sendText('everyone', 'old too');
  await until(() => row.got.size && all.got.size);
  a.stop();
  const dir = path.dirname(a.store.logFile);
  fs.writeFileSync(a.store.logFile, [{ m: row.m, at: row.at }, { d: row.m.id }, { m: all.m, at: all.at }, { d: all.m.id }].map((l) => JSON.stringify(l) + '\n').join(''));
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
  delete state.removed; delete state.removedBy;
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  const again = await person(t, 'A', { dir });
  assert.deepEqual([...again.store.byId.get(row.m.id).got], [b.me.id]);
  assert.equal(again.store.byId.get(all.m.id).got.size, 0);
  assert.equal(again.view().people[0].removed, false);
});

test('taking back a message that is not yours touches nobody\'s file', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c); await link(b, c);
  const { m } = await a.sendBytes('everyone', 'shot.png', Buffer.from('picture'));
  await until(() => b.state.files[m.id]);
  c._publish(c._post('everyone', 'delete', m.id));
  c.sendText('everyone', 'after');
  await until(() => texts(a, 'everyone').includes('after') && texts(b, 'everyone').includes('after'));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(a.state.files[m.id]) && fs.existsSync(b.state.files[m.id]));
  a.deleteMessage(m.id);
  await until(() => !a.state.files[m.id] && !b.state.files[m.id]);
});

test('nobody can put their text under the id of someone else\'s message', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b);
  const { m } = a.sendText('everyone', 'true');
  await until(() => b.store.has(m.id));
  await link(b, c);
  await until(() => c.store.has(m.id));
  const d = await person(t, 'D');
  await link(b, d);
  await until(() => d.store.has(m.id));
  const e = await person(t, 'E');
  await link(b, e);
  const forged = { ...b._post('everyone', 'text', 'false'), id: m.id, n: m.n };
  forged.sig = b.me.sign(JSON.stringify(['lancomm-message-1', forged.id, forged.room, forged.from, forged.name, forged.ts, forged.kind, forged.text, null]));
  assert.equal(e._valid(forged, b.me.id), false);
  delete forged.n;
  assert.equal(e._valid(forged, b.me.id), false);
  assert.equal(e._valid(m, b.me.id), true);
});

test('messages in a group made while someone was away are news to them', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c);
  await unlink(a, b);
  const g = a.saveGroup({ name: 'New', members: [b.me.id] });
  const row = a.sendText(g, 'one');
  await link(a, b);
  await until(() => texts(b, g).length === 1);
  assert.equal(b.view().rooms[g].unread, 1);
  b.markRead(g);
  await until(() => row.read.size === 1);
  // Added later, while away: what came before is history, what came after is news.
  await unlink(a, c);
  await new Promise((r) => setTimeout(r, 5));
  a.saveGroup({ id: g, name: 'New', members: [b.me.id, c.me.id] });
  await new Promise((r) => setTimeout(r, 5));
  a.sendText(g, 'two');
  await link(a, c);
  await until(() => texts(c, g).length === 2);
  assert.equal(c.view().rooms[g].unread, 1);
});

test('someone who left stays out though the owner changed the group unaware, and can be added again', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c);
  const g = a.saveGroup({ name: 'Team', members: [b.me.id, c.me.id] });
  await until(() => b.view().groups.length && c.view().groups.length);
  await unlink(a, b);
  b.leaveGroup(g);
  a.saveGroup({ id: g, name: 'Renamed', members: [b.me.id, c.me.id] });
  await until(() => c.view().groups[0].name === 'Renamed');
  await link(b, c);
  await until(() => c.view().groups[0].members.length === 2);
  assert.equal(b.view().groups.length, 0);
  await link(a, b);
  await until(() => a.view().groups[0].members.length === 2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(b.view().groups.length, 0);
  // Added back while away, so that only the last version is seen.
  await unlink(a, b); await unlink(b, c);
  a.saveGroup({ id: g, name: 'Again', members: [b.me.id, c.me.id] });
  await link(a, b);
  await until(() => b.view().groups.length === 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([a, b].map((n) => n.view().groups[0].members.length), [3, 3]);
});

test('deleting the chat with someone away keeps them in the groups', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  a.saveGroup({ name: 'Team', members: [b.me.id] });
  await unlink(a, b);
  a.removeRoom(dmRoom(a.me.id, b.me.id));
  assert.equal(a.view().people[0]?.name, 'B');
});

test('a download that is cut off goes on by itself from where it was', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const file = path.join(a.dir, 'big.bin');
  const bytes = crypto.randomBytes(30 * 1024 * 1024);
  fs.writeFileSync(file, bytes);
  const { m } = await a.sendFile(dmRoom(a.me.id, b.me.id), file);
  await until(() => b.store.has(m.id));
  const failed = [];
  b.on('failed', (id) => failed.push(id));
  const offsets = [];
  const open = a._openFor;
  a._openFor = async function (id, x, offset) {
    offsets.push(offset);
    const f = await open.call(this, id, x, offset);
    if (offsets.length === 1) { let n = 0; f.stream.on('data', (d) => { n += d.length; if (n > 8e6) f.stream.destroy(new Error('cut')); }); }
    return f;
  };
  b.download(m.id, true);
  await until(() => b.fileState(m.id).state === 'waiting' && offsets.length === 1 && b.retry.size, 20000);
  await unlink(a, b);
  await link(a, b);
  await until(() => b.fileState(m.id).state === 'here', 20000);
  assert.ok(offsets.at(-1) > 0, 'not from the start');
  assert.deepEqual(failed, []);
  assert.ok(fs.readFileSync(b.state.files[m.id]).equals(bytes));
});

test('a file its sender no longer has is tried once, and said only to who asked for it', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, c);
  const file = path.join(a.dir, 'gone.txt');
  fs.writeFileSync(file, 'x');
  const { m } = await a.sendFile('everyone', file);
  fs.rmSync(file);
  const failed = [];
  b.on('failed', (id) => failed.push(id));
  await link(a, b);
  await until(() => b.dead.has(m.id));
  await link(b, c);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(failed, []);
  b.download(m.id, true);
  await until(() => failed.length === 1);
});

test('a download never fills the disk', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const said = [];
  b.on('problem', (x) => said.push(x));
  b._free = async () => 1e6;
  const { m } = await a.sendBytes('everyone', 'a.bin', Buffer.alloc(1000));
  await until(() => said.length === 1);
  assert.match(said[0], /Not enough disk space for a\.bin/);
  b._free = async () => 1e12;
  b.download(m.id, true);
  await until(() => b.state.files[m.id]);
});

test('a burst of messages is a few notices, and none for what was read', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  for (let i = 0; i < 50; i++) a.sendText(room, `m${i}`);
  await until(() => texts(b, room).length === 50);
  assert.deepEqual(b.news, [['m0', 1]]);
  await until(() => b.news.length === 2);
  assert.deepEqual(b.news[1], ['m49', 49]);
  a.sendText(room, 'x'); a.sendText(room, 'y');
  await until(() => texts(b, room).length === 52);
  b.markRead(room);
  await until(() => !b.late.size);
  assert.equal(b.news.length, 2);
  a.sendText(room, 'z');
  await until(() => b.news.length === 3);
  assert.deepEqual(b.news[2], ['z', 1]);
});

test('stopping closes connections that are still being made', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  for (let i = 0; i < 5; i++) a._connect('127.0.0.1', b.port).on('error', () => {});
  a.dial('127.0.0.1', b.port);
  await new Promise((r) => setTimeout(r, 3));
  a.stop();
  b.stop();
  await until(() => !a.sockets.size && !b.sockets.size);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([a.links.size, b.links.size, a.sockets.size, b.sockets.size], [0, 0, 0, 0]);
});

test('a disk that cannot be written to is reported once and does not stop the app', async (t) => {
  const a = await person(t, 'A');
  const said = [];
  a.on('problem', (x) => said.push(x));
  const flush = a.store.flush;
  a.store.flush = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  a.store.save();
  await until(() => said.length === 1);
  a.store.flush = flush;
});

test('a chat closed by a removal is not reported as read', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const row = a.sendText(dmRoom(a.me.id, b.me.id), 'unread');
  await until(() => row.got.size);
  a.removePerson(b.me.id);
  await until(() => b.view().people[0].removedBy);
  assert.equal(b.store.byId.get(row.m.id).seen, false);
});

test('a message taken back goes everywhere, and only its author can do it', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b);
  const row = a.sendText('everyone', 'oops');
  await until(() => texts(b, 'everyone').length === 1);
  assert.throws(() => b.deleteMessage(row.m.id));
  b._publish(b._post('everyone', 'delete', row.m.id));
  a.sendText('everyone', 'fine');
  await until(() => texts(b, 'everyone').includes('fine'));
  assert.equal(b.store.shown('everyone').length, 2, 'someone else cannot');
  a.deleteMessage(row.m.id);
  await until(() => b.store.shown('everyone').length === 1);
  assert.equal(b.view().rooms.everyone.unread, 1);
  await link(b, c);
  await until(() => c.store.shown('everyone').length === 1);
  assert.ok(!texts(c, 'everyone').includes('oops'), 'and it is not passed on');
});

test('a message that waited is unread and announced; old history is not', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const room = dmRoom(a.me.id, b.me.id);
  a.links.get(b.me.id).socket.destroy();
  await until(() => !a.links.size && !b.links.size);
  a.sendText(room, 'first'); a.sendText(room, 'second');
  b.sendText(room, 'written later, here');
  b.markRead(room);
  await link(a, b);
  await until(() => b.news.length);
  assert.deepEqual(b.news, [['second', 2]]);
  assert.equal(b.view().rooms[room].unread, 2);
  assert.ok(b.markRead(room));
  assert.equal(b.view().rooms[room].unread, 0);
  a.sendText('everyone', 'old news');
  const c = await person(t, 'C');
  await link(a, c);
  await until(() => texts(c, 'everyone').length === 1);
  assert.equal(c.view().rooms.everyone.unread, 0);
});

test('a download cut off by closing the app starts again', async (t) => {
  const dir = folder();
  const a = await person(t, 'A');
  let b = await person(t, 'B', { dir });
  await link(a, b);
  b.download = () => {}; // as if it closed before the download got anywhere
  const { m } = await a.sendBytes('everyone', 'z.bin', Buffer.from('zzz'));
  await until(() => b.store.byId.has(m.id));
  b.stop();
  b = await person(t, 'B', { dir });
  await link(a, b);
  await until(() => b.fileState(m.id).state === 'here');
});

test('someone known is reconnected to without any announcement', async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  a.links.get(b.me.id).socket.destroy();
  await until(() => !a.links.size && !b.links.size);
  await until(() => a.links.size && b.links.size, 15000);
});

test('a forged or altered message is dropped', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b);
  const { m } = c.sendText('everyone', 'real');
  a.to(b.me.id, { t: 'msg', m: { ...m, id: crypto.randomUUID(), text: 'forged' } });
  a.to(b.me.id, { t: 'msg', m: { ...m, id: '../../etc' } });
  a.to(b.me.id, { t: 'have', room: '__proto__', ids: [] });
  a.sendText('everyone', 'after');
  await until(() => texts(b, 'everyone').includes('after'));
  assert.deepEqual(texts(b, 'everyone'), ['after']);
});

test('call signals reach the room only', async (t) => {
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((n) => person(t, n)));
  await link(a, b); await link(a, c);
  const got = [];
  b.on('signal', (from, d) => got.push(['b', from, d.k]));
  c.on('signal', () => got.push(['c']));
  const room = dmRoom(a.me.id, b.me.id);
  a.toRoom(room, { t: 'call', d: { room, k: 'in' } });
  a.to(c.me.id, { t: 'call', d: { room, k: 'in' } });
  await until(() => got.length);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(got, [['b', a.me.id, 'in']]);
});

test('two copies find each other by multicast', async (t) => {
  const udpPort = 40000 + Math.floor(Math.random() * 9000);
  const a = await person(t, 'A', { discovery: true, sweep: false, udpPort });
  const b = await person(t, 'B', { discovery: true, sweep: false, udpPort });
  await until(() => a.links.has(b.me.id) && b.links.has(a.me.id), 12000);
});

test('file names cannot leave the folder; subnets are worked out', () => {
  assert.equal(safeFileName('../../.bashrc'), 'bashrc');
  assert.equal(safeFileName('..\\..\\evil.exe'), 'evil.exe');
  assert.equal(safeFileName('con.txt'), '_con.txt');
  assert.equal(safeFileName('...'), 'file');
  const s = subnet({ address: '192.168.7.214', netmask: '255.255.255.0' });
  assert.equal(s.broadcast, '192.168.7.255');
  assert.equal(s.hosts.length, 253);
  assert.equal(subnet({ address: '10.1.2.3', netmask: '255.0.0.0' }).broadcast, '10.255.255.255');
  assert.equal(subnet({ address: '10.1.2.3', netmask: '255.0.0.0' }).hosts.length, 253);
});
});

// Needs 5 GB free in TMPDIR: BIG=1 npm test
test('a file over 4 GB arrives whole', { skip: !process.env.BIG, timeout: 300000 }, async (t) => {
  const [a, b] = await Promise.all(['A', 'B'].map((n) => person(t, n)));
  await link(a, b);
  const size = 5 * 1024 ** 3 + 7;
  const file = path.join(a.dir, 'big.bin');
  fs.writeFileSync(file, 'start');
  fs.truncateSync(file, size);
  fs.appendFileSync(file, 'end');
  const room = dmRoom(a.me.id, b.me.id);
  const { m: { id } } = await a.sendFile(room, file);
  await until(() => b.store.has(id));
  b.download(id);
  await until(() => b.state.files[id], 200000);
  assert.equal(fs.statSync(b.state.files[id]).size, size + 3);
});
