// The node inside the Android app. It talks to the app over a socket in the app's private
// folder, one JSON message a line.
const net = require('node:net');
const { webcrypto } = require('node:crypto');
globalThis.crypto ??= webcrypto; // Node 18 does not define it by itself
const { Node } = require('../core/node');
const surface = require('../core/surface');

const opts = JSON.parse(process.argv[2]);
const app = net.connect(opts.socket);
const tell = (o) => app.write(`${JSON.stringify(o)}\n`);
console.log = console.error = (...a) => tell({ log: a.map((x) => x?.stack || String(x)).join(' ') });
process.on('uncaughtException', (e) => console.error('uncaught', e));
process.on('unhandledRejection', (e) => console.error('unhandled', e));

const node = new Node({ dir: opts.dir, device: opts.device ? `android:${opts.device}` : null, downloads: opts.downloads, host: opts.host, platform: 'Android' });
const common = surface.actions(node);
const actions = {
  ...common,
  settings: () => ({ ...common.settings(), downloads: '' }),
  sendBase64: async (room, name, data) => { await node.sendBytes(room, name, Buffer.from(data, 'base64')); },
  filePath: (id) => node.state.files[id] || null,
  fileName: (id) => node.store.byId.get(id)?.m.file?.name || null,
};

const ready = node.start().then(() => {
  surface.events(node, (...event) => tell({ event }));
  node.on('news', (m, count) => {
    // A call that is ringing right now has its own notice.
    if (m.kind !== 'call' || Date.now() - m.ts > 60000) tell({ notify: surface.notice(node, m, count) });
  });
  const ringing = new Map(); // room -> the sessions already rung for
  let last = null; // the call whose notice is up
  node.on('signal', (from, d) => {
    if (d.k === 'in' && d.ring && ringing.get(d.room) !== d.session) {
      ringing.set(d.room, d.session);
      last = { room: d.room, from };
      tell({ ring: { room: d.room, who: node.state.people[from]?.name || 'Someone' } });
    } else if (d.k === 'out' && last?.room === d.room && last.from === from) {
      last = null;
      tell({ ringEnd: d.room });
    }
  });
  tell({ started: node.port });
});
ready.catch((e) => tell({ log: `could not start: ${e.stack}`, failed: e.message }));

let buf = '';
app.setEncoding('utf8');
app.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) handle(JSON.parse(line));
});
async function handle({ id, name, args }) {
  try {
    await ready;
    if (!Object.hasOwn(actions, name)) throw new Error('Not allowed');
    const value = await actions[name](...args.map((a) => a ?? undefined));
    tell({ id, reply: { value: value ?? null } });
  } catch (e) {
    tell({ id, reply: { error: e.message } });
  }
}
