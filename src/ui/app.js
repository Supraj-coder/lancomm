const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const { dataset, ...rest } = props;
  const e = Object.assign(document.createElement(tag), rest);
  Object.assign(e.dataset, dataset);
  e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return e;
};

const icon = (name) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'use'));
  svg.firstChild.setAttribute('href', `#i-${name}`);
  return svg;
};
// A person keeps one colour everywhere, taken from their id.
const face = (id, name, status) => el('span', { className: `face ${id ? `c${parseInt(id.slice(0, 6), 16) % 8}` : ''}`, ariaHidden: 'true' },
  [...name.trim().split(/\s+/).slice(0, 2).map((w) => [...w][0] || '')].join('').toUpperCase(), status && el('i', { className: `dot ${status}` }));
const roomFace = (r) => {
  const p = dmPerson(r);
  return p ? face(p.id, p.name, p.status) : el('span', { className: 'face room', ariaHidden: 'true' }, icon(r === 'everyone' ? 'office' : 'people'));
};

let view = null;
let link = null; // the app's name, and on Tailscale the sign-in and connection
// What differs between the two apps is only where people are looked for.
const words = () => (link.wan ? {
  all: `Everyone in your Tailscale network with ${link.name}`, hello: 'Say hello. Everyone in your Tailscale network who uses this app will see it.',
  looking: `Nobody else yet. People in your Tailscale network appear here once they sign in to ${link.name}.`,
  nobody: 'Nobody else in your Tailscale network has signed in to this app yet.', held: 'Cannot be reached',
  blocked: (p) => `${p.name} has ${link.name} open, but your Tailscale network does not let the two of you connect. Its admin can allow it: access controls, port 47800 and UDP.`,
  added: 'They are in your list.',
} : {
  all: `Everyone on this network with ${link.name}`, hello: 'Say hello to the office. Everyone on this network will see it.',
  looking: `Looking for others on this network. People appear here as soon as they open ${link.name}.`,
  nobody: 'Nobody else has been seen on this network yet.', held: 'Blocked by a firewall',
  blocked: (p) => `${p.ip} has ${link.name} open, but a firewall on one of the two devices is stopping the connection. Allow ${link.name} through the firewall on either one.`,
  added: `Trying that address. They will appear in the list if ${link.name} is open there.`,
});
let room = 'everyone';
let rows = [];
let oldest = false;
let editing = null;
const drafts = {};
const pending = {}; // room -> files added to the message being written there

const person = (id) => view.people.find((p) => p.id === id);
const nameOf = (id) => (id === view.me.id ? view.me.name : person(id)?.name || rows.find((r) => r.from === id)?.name || 'Someone');
const group = (id) => view.groups.find((g) => g.id === id);
const dmPerson = (r) => view.people.find((p) => p.room === r);
const apart = (p) => !!p && (p.removed || p.removedBy);
const roomName = (r) => (r === 'everyone' ? 'Everyone' : group(r)?.name || dmPerson(r)?.name || 'Conversation');
const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = (t) => new Date(t).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);
const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}
const attempt = (promise) => promise.catch((e) => toast(e.message));

// ---- sidebar ----

// The last thing said, or else what is known about the device.
function lastLine(id, otherwise) {
  const r = view.rooms[id]?.last;
  if (!r) return otherwise;
  const who = r.from === view.me.id ? 'You: ' : id.startsWith('d-') ? '' : `${nameOf(r.from)}: `;
  return who + (r.kind === 'call' ? `started a ${r.text === 'video' ? 'video ' : ''}call` : r.file ? r.file.name : r.text);
}
const when = (t) => (day(t) === day(Date.now()) ? time(t) : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }));

function roomButton(id, name, sub, off) {
  const unread = view.rooms[id]?.unread || 0;
  const inCall = Calls.inRoom(id).length + (Calls.mine?.room === id ? 1 : 0);
  const b = el('button', { type: 'button', className: off ? 'off' : '' },
    roomFace(id), el('span', { className: 'name', textContent: name }),
    inCall ? el('span', { className: 'incall', textContent: 'In call' }) : Music.playing(id) || Music.host?.room === id ? el('span', { className: 'incall', textContent: 'Music' }) : el('span', { className: 'when', textContent: view.rooms[id]?.last ? when(view.rooms[id].last.at) : '' }),
    el('span', { className: 'sub', textContent: sub || '' }), unread ? el('span', { className: 'count', textContent: unread }) : el('span'));
  if (unread) b.classList.add('unread');
  b.setAttribute('aria-current', id === room);
  b.onclick = () => openRoom(id);
  return b;
}

function drawSidebar() {
  $('settingsBtn').replaceChildren(face(view.me.id, view.me.name), el('b', { textContent: view.me.name }), icon('gear'));
  const q = $('search').value.trim().toLowerCase();
  const match = (...s) => !q || s.some((x) => (x || '').toLowerCase().includes(q));
  const latest = (id) => view.rooms[id]?.last?.at || 0;
  const rank = { online: 0, blocked: 1, offline: 2 };
  const same = new Map();
  const shown = view.people.filter((p) => !apart(p));
  for (const p of shown) same.set(p.name.toLowerCase(), (same.get(p.name.toLowerCase()) || 0) + 1);
  const list = shown.filter((p) => match(p.name, p.host, p.ip, p.email))
    .sort((a, b) => rank[a.status] - rank[b.status] || latest(b.room) - latest(a.room) || a.name.localeCompare(b.name));
  const online = shown.filter((p) => p.status === 'online').length;
  $('versions').hidden = !view.newer && !view.tooNew && !view.older;
  $('versions').textContent = view.newer || view.tooNew ? `A newer ${link.name} is in use here${view.newer ? ` (${view.newer}; this is ${view.version})` : ''}. Install it to keep up with everyone.`
    : view.older ? `${view.older === 1 ? '1 device here has' : `${view.older} devices here have`} an older ${link.name} that this version cannot talk to. Ask them to install ${view.version}.` : '';
  const nav = $('rooms');
  const top = nav.scrollTop;
  nav.replaceChildren(
    match('everyone') ? roomButton('everyone', 'Everyone', lastLine('everyone', `${view.people.filter((p) => p.status === 'online').length + 1} online`)) : '',
    el('h2', {}, 'Groups', el('button', { type: 'button', className: 'link', onclick: () => editGroup(null) }, icon('plus'), 'New group')),
    ...view.groups.filter((g) => match(g.name)).sort((a, b) => latest(b.id) - latest(a.id)).map((g) => roomButton(g.id, g.name, lastLine(g.id, people(g.members.length)), !g.active)),
    el('h2', {}, `People (${online} online)`),
    ...list.map((p) => {
      const sub = p.status === 'blocked' ? words().held : lastLine(p.room, [p.email || p.host, p.email ? p.host : p.ip].filter(Boolean).join(', '));
      // Two with one name are told apart: by device when it is one person's, else by their key.
      const twins = shown.filter((x) => x !== p && x.name.toLowerCase() === p.name.toLowerCase());
      const name = !twins.length ? p.name : p.host && twins.every((x) => x.host !== p.host) ? `${p.name} (${p.host})` : `${p.name} (${p.id.slice(0, 4)})`;
      return roomButton(p.room, name, sub, p.status !== 'online');
    }),
    list.length || q ? '' : el('p', { textContent: words().looking }));
  nav.scrollTop = top;
  lan.badge(Object.values(view.rooms).reduce((n, r) => n + r.unread, 0));
}

function drawHead() {
  const g = group(room);
  const p = dmPerson(room);
  $('roomFace').replaceChildren(roomFace(room));
  $('roomName').textContent = roomName(room);
  $('roomSub').textContent = g ? [...g.members].map(nameOf).join(', ')
    : p ? [{ online: p.near ? 'Online on this network' : 'Online', offline: 'Offline', blocked: 'Cannot be reached' }[p.status], p.email, p.platform, p.host, !link.wan && p.ip].filter(Boolean).join(', ')
      : words().all;
  $('roomSub').title = $('roomSub').textContent;
  $('editGroup').hidden = !g?.mine;
  const never = !!p?.id.startsWith('at-'); // seen, but not once connected to
  const active = (!g || g.active) && !never;
  $('composer').hidden = !active;
  $('removeBtn').hidden = never || (!g && !p && !rows.length);
  const here = Calls.mine?.room === room;
  const others = Calls.inRoom(room).length;
  $('callBtn').hidden = here || !active;
  $('callText').textContent = others ? 'Join call' : 'Call';
  $('callBtn').disabled = $('videoBtn').disabled = !others && !!p && p.status !== 'online';
  $('videoBtn').hidden = here || !active;
  // A phone's system does not give an app the sound of the others, so a phone only listens.
  $('playBtn').hidden = lan.platform === 'android' || !active || !!Music.host || !!Music.playing(room);
  $('playBtn').disabled = !!p && p.status !== 'online';
  let notice = '';
  if (p?.status === 'blocked') notice = words().blocked(p);
  else if (p?.status === 'offline') notice = `${p.name} is offline. Messages will be delivered when you are both online.`;
  $('notice').textContent = notice;
  $('notice').hidden = !notice;
}

// The pictures stay the same elements from start to end: taking one out of the page stops it.
function drawStage() {
  const stage = $('stage');
  const c = Calls.mine;
  const here = Calls.present.get(c?.room);
  const wanted = new Map();
  if (c && c.room === room) {
    for (const [id, p] of c.peers) if (here?.get(id)?.cam && p.picture && p.state === 'connected') wanted.set(id, p.picture);
    if (c.picture) wanted.set(view.me.id, c.picture);
  }
  const others = [...wanted.keys()].filter((id) => id !== view.me.id).length;
  stage.dataset.count = others === 1 ? 1 : wanted.size;
  for (const f of [...stage.children]) if (!wanted.has(f.dataset.id)) f.remove();
  for (const [id, picture] of wanted) {
    let f = [...stage.children].find((x) => x.dataset.id === id);
    if (!f) {
      f = el('figure', { dataset: { id } }, el('video', { autoplay: true, playsInline: true, muted: true }), el('figcaption'));
      f.ondblclick = () => (document.fullscreenElement ? document.exitFullscreen() : f.requestFullscreen?.())?.catch?.(() => {});
      stage.append(f);
    }
    const v = f.firstChild;
    if (v.srcObject !== picture) { v.srcObject = picture; v.play().catch(() => {}); }
    f.classList.toggle('me', id === view.me.id);
    f.classList.toggle('corner', id === view.me.id && others === 1);
    f.classList.toggle('mirror', id === view.me.id && c.facing === 'user');
    f.lastChild.textContent = id === view.me.id ? 'You' : nameOf(id);
  }
  drawStage.any = wanted.size > 0;
  const watching = !!c && [...c.peers].some(([id, p]) => here?.get(id)?.cam && p.picture && p.state === 'connected');
  if (c && watching !== !!c.watching) Calls.phone(watching);
  stage.hidden = !wanted.size || c.chat;
  document.body.classList.toggle('watching', !stage.hidden);
}

function drawCall() {
  drawStage();
  const bar = $('callBar');
  const c = Calls.mine;
  const shown = c ? c.room : room;
  const others = Calls.inRoom(shown);
  bar.hidden = !c && !others.length;
  if (bar.hidden) return;
  const chip = (id, note) => el('span', { className: 'chip', dataset: { id } }, id === view.me.id ? 'You' : nameOf(id), note && el('small', { textContent: ` ${note}` }));
  const chips = others.map((id) => {
    const p = Calls.present.get(shown).get(id);
    const state = c?.peers.get(id)?.state;
    return chip(id, c && state !== 'connected' ? (state === 'failed' ? 'cannot connect' : 'connecting') : p.muted ? 'muted' : '');
  });
  if (!c) {
    bar.replaceChildren(el('b', { textContent: 'Call in progress' }), el('div', { className: 'who' }, ...chips));
    return;
  }
  const mute = el('button', { type: 'button', textContent: c.stream ? (c.muted ? 'Unmute' : 'Mute') : 'Listening only', disabled: !c.stream, onclick: () => Calls.mute(!c.muted) });
  bar.replaceChildren(
    c.room === room ? '' : el('button', { type: 'button', className: 'link', textContent: roomName(c.room), onclick: () => openRoom(c.room) }),
    el('div', { className: 'who' }, chip(view.me.id, c.muted ? 'muted' : ''), ...chips, others.length ? '' : el('span', { textContent: Calls.ringsFor(c.room) ? 'Calling…' : 'Waiting for others to join' })),
    mute,
    el('button', { type: 'button', textContent: c.cam ? 'Camera off' : 'Camera on', onclick: () => attempt(Calls.camera(!c.cam)) }),
    drawStage.any ? el('button', { type: 'button', textContent: c.chat ? 'Show video' : 'Show chat', onclick: () => { c.chat = !c.chat; draw(); if (!c.chat) near = true; } }) : '',
    lan.platform === 'android' && c.cam ? el('button', { type: 'button', textContent: 'Flip', onclick: () => attempt(Calls.flip()) }) : '',
    lan.platform === 'android' ? el('button', { type: 'button', textContent: c.loud ? 'Earpiece' : 'Loudspeaker', onclick: () => { c.loud = !c.loud; lan.loud(c.loud); draw(); } }) : '',
    el('button', { type: 'button', className: 'danger', textContent: 'Leave', onclick: () => Calls.leave() }));
}

// What is played or listened to here shows in every room, as it goes on in all of them.
function drawMusic() {
  const { host: h, heard: l } = Music;
  const at = h?.room || l?.room || room;
  const from = l?.from || Music.playing(at);
  $('musicBar').hidden = !h && !from;
  if (!h && !from) return;
  const n = Music.count(at);
  const where = at === room ? '' : ` in ${roomName(at)}`;
  $('musicText').textContent = h ? `You are playing this computer's sound${where}` : `${nameOf(from)} is playing music${where}`;
  $('musicNote').textContent = h?.held ? 'On hold while you are in a call.'
    : h?.quiet ? `There is no sound from this computer. Start a song${/Mac/.test(navigator.platform) ? `, and allow ${link.name} to record audio in System Settings, Privacy & Security` : ''}.`
      : l && l.state !== 'connected' ? 'Connecting…' : n ? `${n} listening` : h ? 'Nobody is listening yet.' : '';
  $('musicNote').title = h ? [...h.peers.keys()].map(nameOf).join(', ') : '';
  $('volume').hidden = !l;
  $('musicBtn').textContent = h ? 'Stop' : l ? 'Leave' : 'Listen';
  $('musicBtn').className = h ? 'danger' : l ? '' : 'primary';
}

const draw = () => { if (view) { drawSidebar(); drawHead(); drawCall(); drawMusic(); } };

// ---- conversation ----

function linkify(text) {
  return text.split(/(https?:\/\/[^\s<>"']+)/g).map((s, i) => (i % 2 ? el('a', { href: s, target: '_blank', rel: 'noreferrer', textContent: s }) : s));
}

function fileBody(r) {
  const f = r.file;
  const box = el('div', { className: 'bubble file' });
  if (f.state === 'here' && /\.(png|jpe?g|gif|webp)$/i.test(f.name)) {
    box.append(el('img', { src: lan.fileUrl(r.id), alt: f.name, onclick: () => attempt(lan.open(r.id)), onload: () => { if (near) bottom(); } }));
  }
  box.append(el('div', { className: 'what' }, el('span', { className: 'paper' }, icon('file')), el('div', {}, el('b', { textContent: f.name }), el('small', { textContent: size(f.size) }))));
  const act = (label, fn) => el('button', { type: 'button', className: 'link', textContent: label, onclick: () => attempt(fn(r.id)) });
  if (f.state === 'loading') box.append(el('progress', { max: f.size || 1, value: f.got }));
  else if (f.state === 'waiting') box.append(el('div', { textContent: 'Downloads when someone who has it is online' }));
  else if (f.state === 'here') box.append(el('div', { className: 'line' }, act('Open', lan.open), act(lan.platform === 'android' ? 'Save to Downloads' : 'Show in folder', lan.reveal)));
  else if (r.from === view.me.id) box.append(el('div', { textContent: 'Moved or deleted on this device' }));
  else box.append(el('div', { className: 'line' }, act(f.state === 'gone' ? 'Download again' : 'Download', lan.download)));
  return box;
}

// Where a message of mine has got to. In a group or Everyone, pressing it names the people.
function receipt(r) {
  const [got, read] = [r.got, r.read].map((ids) => ids.filter((id) => id !== view.me.id));
  const show = (name, text, cls = '') => [icon(name), text, cls];
  const others = group(r.room)?.members.filter((id) => id !== view.me.id);
  const count = (ids) => (others ? `${ids.filter((id) => others.includes(id)).length} of ${others.length}` : ids.length);
  const all = (ids) => others?.length && others.every((id) => ids.includes(id));
  if (r.room.startsWith('d-')) {
    const [i, text, cls] = read.length ? show('got', 'Read', 'read') : got.length ? show('got', 'Received') : show('wait', 'Waiting');
    return el('span', { className: `receipt ${cls}` }, i, text);
  }
  const [i, text, cls] = all(read) ? show('got', 'Read by all', 'read') : read.length ? show('got', `Read by ${count(read)}`)
    : got.length ? show('got', `Received by ${count(got)}`) : show('sent', 'Sent');
  const names = (ids) => ids.map(nameOf).join(', ');
  const only = got.filter((id) => !read.includes(id));
  const who = [read.length && `Read by ${names(read)}.`, only.length && `Received by ${names(only)}.`].filter(Boolean).join(' ') || 'Nobody has received this yet.';
  return el('button', { type: 'button', className: `receipt ${cls}`, title: who, onclick: () => toast(who) }, i, text);
}

function drawRow(r, prev) {
  if (r.kind === 'call') return el('li', { className: 'call', textContent: `${r.from === view.me.id ? 'You' : nameOf(r.from)} started a ${r.text === 'video' ? 'video ' : ''}call, ${time(r.at)}`, dataset: { id: r.id } });
  const mine = r.from === view.me.id;
  const first = !prev || prev.kind === 'call' || prev.from !== r.from || r.at - prev.at > 300000 || day(prev.at) !== day(r.at);
  const dm = r.room.startsWith('d-');
  const drop = mine && el('button', { type: 'button', className: 'link', textContent: 'Delete', onclick: () => deleteMessage(r) });
  return el('li', { className: `${mine ? 'mine' : dm ? '' : 'faced'} ${first ? 'first' : ''}`, dataset: { id: r.id } },
    first && !mine && !dm && face(r.from, nameOf(r.from)),
    first && !mine && !dm && el('div', { className: 'from', textContent: nameOf(r.from) }),
    r.file ? fileBody(r) : el('div', { className: 'bubble' }, ...linkify(r.text)),
    el('div', { className: 'time', }, time(r.at), mine && receipt(r), drop));
}

let near = true;
const bottom = () => { $('log').scrollTop = $('log').scrollHeight; };

function drawLog(keep) {
  const log = $('log');
  const from = log.scrollHeight - log.scrollTop;
  const out = [];
  rows.forEach((r, i) => {
    if (!i || day(rows[i - 1].at) !== day(r.at)) out.push(el('li', { className: 'day', textContent: day(r.at) }));
    out.push(drawRow(r, rows[i - 1]));
  });
  if (!rows.length) out.push(el('li', { className: 'empty', textContent: room === 'everyone' ? words().hello : 'No messages yet.' }));
  log.replaceChildren(...out);
  if (keep) log.scrollTop = log.scrollHeight - from;
  else if (near) bottom();
}

function redrawRow(id) {
  const i = rows.findIndex((r) => r.id === id);
  const old = $('log').querySelector(`li[data-id="${id}"]`);
  if (i < 0 || !old) return;
  old.replaceWith(drawRow(rows[i], rows[i - 1]));
  if (near) bottom();
}

// With keepList a phone goes on showing the list, so nothing in the room counts as read.
async function openRoom(id, keepList = false) {
  if (!keepList) document.body.classList.remove('list');
  drafts[room] = $('text').value;
  room = id;
  $('text').value = drafts[id] || '';
  grow();
  drawFiles();
  if (hideBanner.room === id) hideBanner();
  const page = await lan.page(id);
  if (room !== id) return;
  rows = page;
  oldest = page.length < 60;
  near = true;
  drawLog();
  await seen();
  draw();
  if (lan.platform !== 'android') $('text').focus();
}

// On a phone the list and the conversation take turns.
const inList = () => document.body.classList.contains('list') && innerWidth <= 640;
function showList() { document.body.classList.add('list'); draw(); }
$('back').onclick = showList;
// The phone's own back button: true when there was something here to go back from.
window.goBack = () => {
  const open = document.querySelector('dialog[open]:not(#welcome)');
  if (open) { open.close(); return true; }
  if (inList() || innerWidth > 640) return false;
  showList();
  return true;
};

async function seen() {
  if ((lan.platform === 'android' ? !window.away : document.hasFocus()) && !document.hidden && !inList() && near && await lan.markRead(room)) await refresh();
}

// Whether a person is still in a room, for music that is going on there.
function mayHear(r, id) {
  if (r === 'everyone') return true;
  if (r.startsWith('d-')) return !!dmPerson(r) && !apart(dmPerson(r));
  return !!group(r)?.active && group(r).members.includes(id);
}

async function refresh() {
  const before = view;
  view = await lan.view();
  // The room may have changed while waiting, so only the one open now is judged.
  const lost = room.startsWith('g-') && !group(room);
  if (lost || (apart(dmPerson(room)) && !refresh.mine)) {
    const name = before?.groups.find((g) => g.id === room)?.name || 'The group';
    Calls.closed(room);
    Music.check(mayHear);
    if (!refresh.mine) toast(lost ? `${name} was deleted, or you were removed from it.` : 'That conversation is no longer available.');
    await openRoom('everyone', inList());
    return;
  }
  // Someone who could not be reached has now been, or is gone.
  const was = before?.people.find((p) => p.room === room && p.id.startsWith('at-'));
  if (was && !dmPerson(room)) return openRoom(view.people.find((p) => p.ip === was.ip)?.room || 'everyone', inList());
  const other = Calls.mine && dmPerson(Calls.mine.room);
  if (apart(other)) { Calls.closed(other.room); toast('The call ended.'); }
  const inCall = Calls.mine && group(Calls.mine.room);
  if (Calls.mine?.room.startsWith('g-') && !inCall?.active) { Calls.closed(Calls.mine.room); toast('You are no longer in that group, so the call ended.'); }
  Music.check(mayHear);
  draw();
}

document.addEventListener('visibilitychange', () => { if (view) seen(); });

$('log').onscroll = async () => {
  const log = $('log');
  near = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  if (near) seen();
  if (log.scrollTop > 80 || oldest || !rows.length || openRoom.loading) return;
  openRoom.loading = true;
  const id = room;
  const more = await lan.page(id, rows[0].id);
  openRoom.loading = false;
  if (room !== id) return;
  oldest = more.length < 60;
  if (more.length) { rows = [...more, ...rows]; drawLog(true); }
};

// ---- deleting ----

function confirmed(title, text, yes, other = '') {
  $('confirmOther').hidden = !other;
  $('confirmOther').textContent = other;
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmYes').textContent = yes;
  $('confirm').returnValue = 'no';
  $('confirm').showModal();
  return new Promise((r) => { $('confirm').onclose = () => r({ yes: 'yes', other: 'other' }[$('confirm').returnValue] || ''); });
}

$('removeBtn').onclick = async () => {
  const id = room;
  const g = group(id);
  const p = dmPerson(id);
  const name = roomName(id);
  const [title, text, yes, act] = g?.mine
    ? [`Delete ${name}?`, 'The group and its messages are removed for every member. Files people already received stay in their Downloads.', 'Delete group', lan.deleteGroup]
    : g ? [`Delete ${name}?`, 'You leave the group, and it and its messages are removed from this device. The other members keep it: only the person who made it can delete it for everyone.', 'Delete group', lan.leaveGroup]
        : p ? [`Delete chat or remove ${name}?`, `Remove person takes you off each other's list, and neither of you can message or call the other, until you restore them in Settings. You still see each other in Everyone and in groups. Delete chat only clears this conversation on this device.`, 'Remove person', () => lan.removePerson(p.id)]
          : ['Delete the messages to everyone?', 'They are removed from this device only.', 'Delete', lan.removeRoom];
  const answer = await confirmed(title, text, yes, p ? 'Delete chat' : '');
  if (!answer) return;
  refresh.mine = true;
  try {
    if (Calls.mine?.room === id && g) Calls.leave();
    if (answer === 'yes' && p) Calls.closed(id);
    await (answer === 'other' ? lan.removeRoom : act)(id);
    await refresh();
    document.body.classList.add('list');
    if (!g) { await openRoom((dmPerson(id) && !apart(dmPerson(id))) || id === 'everyone' ? id : 'everyone', true); }
    showList();
  } catch (e) { toast(e.message); } finally { refresh.mine = false; }
};

async function deleteMessage(r) {
  if (await confirmed('Delete this message?', 'It is removed for everyone who has it, as soon as their device is online.', 'Delete')) attempt(lan.deleteMessage(r.id));
}

// On a phone there is no pointer to hover with: tapping a message shows what can be done.
$('log').addEventListener('click', (e) => {
  const li = e.target.closest('li');
  $('log').querySelectorAll('li.picked').forEach((x) => { if (x !== li) x.classList.remove('picked'); });
  if (li && !e.target.closest('a, button, img')) li.classList.toggle('picked');
});

// ---- composer ----

const grow = () => { const t = $('text'); t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight + 2, 160)}px`; };
$('text').oninput = grow;
$('text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('composer').requestSubmit(); } };
$('composer').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('text').value;
  const files = pending[room] || [];
  if (!text.trim() && !files.length) return;
  near = true;
  // Cleared first: a second Enter must not send it twice, nor a slow send wipe what comes next.
  const id = room;
  $('text').value = '';
  delete pending[id];
  grow();
  drawFiles();
  try {
    if (text.trim()) await lan.sendText(id, text);
  } catch (err) {
    toast(err.message);
    if (room !== id) drafts[id] ||= text;
    else if (!$('text').value) { $('text').value = text; grow(); }
    if (files.length) addFiles(id, files);
    return;
  }
  if (files.length) await sendAll(id, files);
};
// Files wait above the message box until the message is sent, each { name, size, file or path }.
function addFiles(id, items) {
  pending[id] = [...(pending[id] || []), ...items];
  if (room !== id) return;
  drawFiles();
  if (lan.platform !== 'android') $('text').focus();
}
const fromFiles = (files) => files.map((file) => ({ file, name: file.name, size: file.size }));
function drawFiles() {
  const list = pending[room] || [];
  $('files').hidden = !list.length || $('composer').hidden;
  $('files').querySelectorAll('img').forEach((i) => URL.revokeObjectURL(i.src));
  $('files').replaceChildren(...list.map((x) => el('div', { className: 'waiting' },
    x.file?.type.startsWith('image/') ? el('img', { src: URL.createObjectURL(x.file), alt: '' }) : el('span', { className: 'paper' }, icon('file')),
    el('div', {}, el('b', { textContent: x.name }), el('small', { textContent: size(x.size) })),
    el('button', { type: 'button', textContent: '×', title: 'Do not send this', ariaLabel: `Do not send ${x.name}`, onclick: () => {
      pending[room] = list.filter((y) => y !== x);
      if (x.path) lan.unpick(x.path).catch(() => {});
      drawFiles();
    } }))));
}
async function sendAll(id, files) {
  sendAll.busy = (sendAll.busy || 0) + 1;
  $('attach').title = 'Preparing the files';
  $('attach').classList.add('busy');
  const failed = [];
  for (const x of files) {
    try { await (x.path ? lan.sendPaths(id, [x.path]) : lan.sendFiles(id, [x.file])); } catch (e) { failed.push(x); toast(e.message); }
  }
  if (failed.length) addFiles(id, failed);
  if (--sendAll.busy) return;
  $('attach').title = 'Attach files';
  $('attach').classList.remove('busy');
}
$('attach').onclick = async () => {
  const id = room;
  if (lan.platform === 'android') {
    const picked = await lan.pickFiles().catch((e) => toast(e.message));
    if (picked?.length) addFiles(id, picked);
    return;
  }
  const input = el('input', { type: 'file', multiple: true, onchange: () => addFiles(id, fromFiles([...input.files])) });
  input.click();
};
$('text').onpaste = (e) => {
  const files = [...e.clipboardData.files];
  if (!files.length) return;
  e.preventDefault();
  const now = new Date().toLocaleString('sv').replace(/:/g, '.');
  addFiles(room, fromFiles(files.map((f) => (f.name === 'image.png' ? new File([f], `Screenshot ${now}.png`, { type: f.type }) : f))));
};
let drags = 0;
const canDrop = (e) => [...e.dataTransfer.types].includes('Files') && !$('composer').hidden;
document.ondragenter = (e) => { if (canDrop(e)) { drags++; $('drop').hidden = false; } };
document.ondragleave = () => { drags = Math.max(0, drags - 1); if (!drags) $('drop').hidden = true; };
document.ondragover = (e) => e.preventDefault();
document.ondrop = (e) => {
  e.preventDefault();
  drags = 0;
  $('drop').hidden = true;
  if (canDrop(e) && e.dataTransfer.files.length) addFiles(room, fromFiles([...e.dataTransfer.files]));
};

// ---- calls ----

$('callBtn').onclick = () => attempt(Calls.join(room));
$('videoBtn').onclick = () => attempt(Calls.join(room, true));
Calls.onchange = () => { Music.hold(); draw(); };
Calls.onnote = toast;
Calls.near = (id) => (id ? !!person(id)?.near : view.people.some((p) => p.near)); // no id: anyone
Calls.onring = (r) => {
  $('ring').hidden = !r;
  if (!r) return;
  const text = `${nameOf(r.from)} is ${r.video ? 'video ' : ''}calling${r.room.startsWith('d-') ? '' : ` ${roomName(r.room)}`}`;
  $('acceptVideo').hidden = !r.video;
  $('ringFace').replaceChildren(face(r.from, nameOf(r.from)));
  $('ringText').textContent = text;
  lan.attention('Incoming call', text);
};
const answer = (video) => { const r = Calls.ringing; if (r) { openRoom(r.room); attempt(Calls.join(r.room, video)); } };
$('accept').onclick = () => answer(false);
$('acceptVideo').onclick = () => answer(true);
$('decline').onclick = () => Calls.decline();

// ---- music ----

$('playBtn').onclick = () => {
  const id = room;
  $('playTitle').textContent = `Play music ${id.startsWith('g-') ? 'in' : 'to'} ${roomName(id)}`;
  $('play').returnValue = 'no';
  $('play').onclose = () => { if ($('play').returnValue === 'yes') attempt(Music.start(id)); };
  $('play').showModal();
};
$('musicBtn').onclick = () => (Music.host ? Music.stop() : Music.heard ? Music.stopListening() : Music.listen(room));
$('volume').value = localStorage.musicVolume ?? 0.7;
$('volume').oninput = () => Music.setVolume($('volume').value);
Object.assign(Music, { onchange: draw, onnote: toast, near: Calls.near, nameOf, inCall: () => !!Calls.mine });

// ---- groups and settings ----

function editGroup(g) {
  editing = g;
  $('groupTitle').textContent = g ? 'Edit group' : 'New group';
  $('groupName').value = g?.name || '';
  const list = view.people.filter((p) => (p.status !== 'blocked' && !apart(p)) || g?.members.includes(p.id)).sort((a, b) => a.name.localeCompare(b.name));
  $('groupPeople').replaceChildren(...(list.length ? list.map((p) => el('label', { className: 'check' },
    el('input', { type: 'checkbox', value: p.id, checked: !!g?.members.includes(p.id) }), face(p.id, p.name), `${p.name}${p.host ? `, ${p.host}` : ''}`))
    : [el('p', { textContent: words().nobody })]));
  $('group').showModal();
}
$('editGroup').onclick = () => editGroup(group(room));
$('groupCancel').onclick = () => $('group').close();
$('group').querySelector('form').onsubmit = async (e) => {
  e.preventDefault();
  const members = [...$('groupPeople').querySelectorAll('input:checked')].map((i) => i.value);
  members.push(...(editing?.members || []).filter((id) => id !== view.me.id && !person(id))); // members who could not be listed stay
  if (!members.length) return toast('Choose at least one person.');
  try {
    const id = await lan.saveGroup({ id: editing?.id, name: $('groupName').value, members });
    $('group').close();
    await refresh();
    openRoom(id);
  } catch (err) { toast(err.message); }
};

$('settingsBtn').onclick = async () => {
  const s = await lan.settings();
  $('setName').value = view.me.name;
  $('autostart').checked = s.autostart;
  $('account').hidden = !link.wan;
  $('accountText').textContent = link.login || '';
  $('about').textContent = link.wan ? `${s.downloads ? `Received files are kept in ${s.downloads}. ` : ''}Version ${s.version}.` : `This device's address: ${s.addresses.join(' or ') || 'not on a network'}. ${s.downloads ? `Received files are kept in ${s.downloads}.` : ''} Version ${s.version}.`;
  const drawRemoved = () => {
    const gone = view.people.filter((p) => p.removed);
    $('removedBox').hidden = !gone.length;
    $('removed').replaceChildren(...gone.map((p) => el('div', { className: 'line' }, `${p.name}${p.host ? `, ${p.host}` : ''}`,
      el('button', { type: 'button', textContent: 'Restore', onclick: async () => { await attempt(lan.restorePerson(p.id)); await refresh(); drawRemoved(); if (p.removedBy) toast(`${p.name} has also removed you. They appear here once they restore you.`); } }))));
  };
  drawRemoved();
  $('addIpBtn').onclick = () => attempt((async () => {
    const back = await lan.addAddress($('addIp').value.trim());
    $('addIp').value = '';
    toast(back.length ? `${back.join(', ')} restored.` : words().added);
    await refresh();
    drawRemoved();
  })());
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  for (const [box, kind, key] of [['mic', 'audioinput', 'mic'], ['speaker', 'audiooutput', 'speaker'], ['camera', 'videoinput', 'camera']]) {
    const found = devices.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default');
    $(box).replaceChildren(el('option', { value: '', textContent: 'System default' }), ...found.map((d, i) => el('option', { value: d.deviceId, textContent: d.label || `Device ${i + 1}` })));
    $(box).value = found.some((d) => d.deviceId === localStorage[key]) ? localStorage[key] : '';
  }
  $('settings').showModal();
};
$('quit').onclick = () => lan.quit();
$('camera').onchange = () => { localStorage.camera = $('camera').value; if (Calls.mine?.cam) attempt(Calls.camera(true)); };
$('signOut').onclick = async () => {
  if (!await confirmed('Sign out?', 'Others can no longer reach you here. Your conversations stay on this device for when you sign in again.', 'Sign out')) return;
  Calls.leave();
  Music.stop();
  Music.stopListening();
  $('settings').close();
  attempt(lan.signOut());
};
$('mic').onchange = () => { localStorage.mic = $('mic').value; if (Calls.mine) toast('The new microphone is used from your next call.'); };
$('speaker').onchange = () => { localStorage.speaker = $('speaker').value; Calls.setSpeaker($('speaker').value); Music.setSpeaker($('speaker').value); };
$('autostart').onchange = () => lan.setAutostart($('autostart').checked).catch((e) => { $('autostart').checked = !$('autostart').checked; toast(e.message); });
$('settings').onclose = () => { const n = $('setName').value.trim(); if (n && n !== view.me.name) attempt(lan.setName(n)); };
$('welcome').oncancel = (e) => e.preventDefault();
$('welcome').onclose = async () => {
  const name = $('welcomeName').value.trim();
  if (!name) return $('welcome').showModal();
  await attempt(lan.setName(name));
  if ($('welcomeAuto').checked) lan.setAutostart(true).catch(() => {});
  await refresh();
  $('text').focus();
};
$('search').oninput = drawSidebar;

// ---- a message somewhere else in the app ----

function ping() {
  const ctx = new AudioContext();
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.setValueAtTime(660, 0);
  o.frequency.setValueAtTime(880, ctx.currentTime + 0.09);
  g.gain.setValueAtTime(0.08, ctx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
  o.connect(g).connect(ctx.destination);
  o.onended = () => ctx.close();
  o.start();
  o.stop(ctx.currentTime + 0.3);
}
function hideBanner() { clearTimeout(hideBanner.timer); $('banner').hidden = true; hideBanner.room = null; }
function banner(n) {
  if (!n.focused) { if (n.sound) ping(); return; } // the system shows it, on Linux without a sound
  const open = lan.platform === 'android' ? !window.away && !document.hidden : n.focused;
  if (!open || (n.room === room && near && !inList())) return;
  clearTimeout(hideBanner.timer);
  hideBanner.room = n.room;
  hideBanner.timer = setTimeout(hideBanner, 7000);
  $('banner').replaceChildren(roomFace(n.room), el('span', {}, el('b', { textContent: n.title }), el('small', { textContent: n.body })));
  $('banner').hidden = false;
  $('banner').onclick = () => { hideBanner(); openRoom(n.room); };
  ping();
}

// ---- signing in ----

let connectedAt = Date.now();
function drawLink() {
  document.title = link.name;
  for (const x of document.querySelectorAll('[data-app]')) x.textContent = link.name;
  $('signin').hidden = link.open || !link.wan;
  if (!link.wan) return;
  const { state } = link;
  if (state === 'Running') connectedAt = Date.now();
  const same = link.deviceLogin ? ` This computer's Tailscale is signed in as ${link.deviceLogin}: use that one to be with the same people.` : '';
  $('signText').textContent = state === 'NeedsMachineAuth' ? 'You are signed in. Your Tailscale network asks its admin to approve new devices, so this one has to wait for that. It goes on by itself afterwards.'
    : `Sign in with the email you use for Tailscale. Everyone in the same Tailscale network can then message and call each other, wherever they are.${same}`;
  $('signBtn').disabled = signing.busy || state === 'NeedsMachineAuth' || state === 'Running';
  $('signBtn').textContent = signing.busy ? 'Opening your browser…' : state === 'Running' ? 'Signing in…' : 'Sign in with Tailscale';
  // A sign-in runs out after some months, and a connection comes and goes; the conversations stay.
  const lost = link.open && state !== 'Running';
  const near = lost && view ? view.people.filter((p) => p.near).length : 0;
  $('linkNote').hidden = !lost || (state !== 'NeedsLogin' && Date.now() - connectedAt < 6000);
  $('linkNote').replaceChildren(state === 'NeedsLogin' ? 'Tailscale needs you to sign in again. ' : state === 'NeedsMachineAuth' ? 'An admin of your Tailscale network has to approve this device.'
    : near ? `Tailscale cannot be reached. ${near === 1 ? 'One person' : `${near} people`} on this network can still be reached. The others get what you write once it is back.`
      : 'Connecting. What you write now is sent once there is a connection.',
    state === 'NeedsLogin' ? el('button', { type: 'button', className: 'link', textContent: 'Sign in', onclick: signing }) : '');
  if (link.open && state === 'Running' && link.deviceLogin && link.deviceLogin !== link.login && !drawLink.told) {
    drawLink.told = true;
    toast(`This computer's Tailscale is ${link.deviceLogin}, but you signed in here as ${link.login}. You see the people ${link.login} shares a network with.`);
  }
}
async function signing() {
  if (signing.busy) return;
  signing.busy = true;
  $('signNote').textContent = '';
  drawLink();
  try {
    if (!link.open) lan.setAutostart($('signAuto').checked).catch(() => {});
    await lan.signIn();
    $('signNote').textContent = 'Finish in your browser, then come back here.';
  } catch (e) {
    $('signNote').textContent = e.message;
    if (link.open) toast(e.message);
  }
  signing.busy = false;
  drawLink();
}
$('signBtn').onclick = signing;
setInterval(() => { if (link?.wan && link.state !== 'Running') drawLink(); }, 3000);

// ---- news from the network ----

// News comes in bursts, so it is drawn together: a few changed rows by themselves, else the
// whole log. On a slow computer the pause grows with the time drawing takes, to leave it room.
const stale = new Set();
let whole = false;
let pause = 40;
function redrawSoon(id) {
  if (id) stale.add(id); else whole = true;
  redrawSoon.timer ??= setTimeout(redraw, pause);
}
async function redraw() {
  const began = performance.now();
  redrawSoon.timer = null;
  const [all, ids] = [whole || stale.size > 8, [...stale]];
  whole = false;
  stale.clear();
  if (all) {
    rows.sort((x, y) => x.at - y.at);
    // A room left open for days must not grow without end; scrolling up fetches the rest again.
    if (near && rows.length > 300) { rows = rows.slice(-200); oldest = false; }
    drawLog();
  } else ids.forEach(redrawRow);
  pause = Math.min(Math.max(40, (performance.now() - began) * 4), 1000);
  if (all) await seen();
}

lan.on(async (type, a, b) => {
  if (type === 'reset') { Calls.leave(); Music.stop(); return location.reload(); }
  if (type === 'link') { link = await lan.link(); drawLink(); return; }
  if (!view) return type === 'problem' || type === 'toast' ? toast(a) : undefined;
  if (type === 'change') return refresh();
  if (type === 'banner') return banner(a);
  if (type === 'focus') return seen();
  if (type === 'toast') return toast(a);
  if (type === 'goto') return openRoom(a);
  if (type === 'problem') return toast(a);
  if (type === 'failed') { const r = rows.find((x) => x.id === a); return toast(r ? `${r.file.name} could not be downloaded. The sender may have moved it.` : 'A file could not be downloaded.'); }
  if (type === 'signal') return (b.k === 'music' ? Music : Calls).signal(a, b).catch((e) => console.error('call', e));
  if (type === 'online') {
    const p = view && person(a); // a call may start at once, and must know which way they are reached
    if (p) p.near = b;
    Music.online(a);
    return Calls.online(a);
  }
  if (type === 'offline') { Music.offline(a); return Calls.offline(a); }
  if (type === 'receipts') { for (const x of a) { const r = rows.find((y) => y.id === x.id); if (r) { Object.assign(r, x); redrawSoon(x.id); } } return; }
  if (type === 'file') { const r = rows.find((x) => x.id === a.id); if (r) { r.file = a.file; redrawRow(a.id); } return; }
  if (type === 'message') {
    if (a.kind === 'delete') {
      rows = rows.filter((r) => !(r.id === a.text && r.from === a.from));
    } else if (a.room === room && !rows.some((r) => r.id === a.id)) {
      rows.push(a);
    }
    // Drawn together: someone new here is sent weeks of messages at once.
    if (a.room === room) redrawSoon();
    refresh.timer ??= setTimeout(() => { refresh.timer = null; refresh(); }, 80);
  }
});

(async () => {
  document.body.classList.toggle('android', lan.platform === 'android');
  link = await lan.link();
  if (link.wan) { $('addText').textContent = 'Enter the email they sign in to Tailscale with.'; $('addIp').placeholder = 'name@example.com'; $('addIp').ariaLabel = 'Email'; }
  drawLink();
  if (!link.open) return;
  view = await lan.view();
  Calls.init(view.me.id);
  Music.init(view.me.id);
  document.body.classList.add('list');
  await openRoom('everyone', true);
  draw();
  if (!view.me.name) $('welcome').showModal();
})();
