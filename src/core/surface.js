// What the window may ask of the node, and what the node tells the window. The desktop and
// Android shells both use this and add only what their system does differently.
const nodeNet = require('node:net');
const { lanInterfaces } = require('./discovery');

const actions = (node) => ({
  view: () => node.view(),
  page: (room, before) => node.store.page(String(room), before ?? null).map((r) => node.row(r)),
  sendText: (room, text) => { node.sendText(room, text); },
  sendPaths: async (room, paths) => { 
    // One bad file must not hold back the others.
    let failed = null;
    for (const p of paths) if (p) await node.sendFile(room, p).catch((e) => { failed ??= e; });
    if (failed) throw failed;
  },
  logCall: (room) => { node.logCall(room); },
  saveGroup: (g) => node.saveGroup(g),
  deleteGroup: (id) => node.deleteGroup(id),
  leaveGroup: (id) => node.leaveGroup(id),
  removeRoom: (room) => node.removeRoom(room),
  removePerson: (id) => node.removePerson(id),
  restorePerson: (id) => node.restorePerson(id),
  deleteMessage: (id) => node.deleteMessage(id),
  download: (id) => node.download(id, true),
  markRead: (room) => node.markRead(room),
  setName: (name) => node.setName(name),
  addAddress: (ip) => {
    if (!nodeNet.isIPv4(ip)) throw new Error('Enter an address like 192.168.1.20.');
    return node.addAddress(ip);
  },
  // to: a person's id, or null for everyone in the room
  signal: (to, d) => { if (to) node.to(to, { t: 'call', d }); else node.toRoom(d.room, { t: 'call', d }); },
  settings: () => ({ addresses: lanInterfaces().map((i) => i.address), port: node.port, downloads: node.downloads }),
});

function events(node, send) {
  let pending = null;
  node.on('change', () => { pending ??= setTimeout(() => { pending = null; send('change'); }, 100); });
  node.on('message', (row) => send('message', node.row(row)));
  node.on('file', (id) => { const row = node.store.byId.get(id); if (row) send('file', node.row(row)); });
  for (const e of ['failed', 'problem', 'receipts', 'signal', 'online', 'offline', 'reset']) node.on(e, (...a) => send(e, ...a));
}

function notice(node, m, count = 1) {
  const group = node.state.groups[m.room];
  const who = node.state.people[m.from]?.name || m.name;
  return {
    room: m.room,
    title: m.room.startsWith('d-') ? who : `${who} in ${group ? group.name : 'Everyone'}`,
    body: count > 1 ? `${count} messages while you were away` : m.kind === 'call' ? 'Started a call' : m.kind === 'file' ? `Sent ${m.file.name}` : m.text.slice(0, 200),
  };
}

module.exports = { actions, events, notice };
