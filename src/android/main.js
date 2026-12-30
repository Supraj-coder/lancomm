// The node inside the Android app. It talks to the app over a socket in the app's private
// folder, one JSON message a line.
const net = require('node:net');
const { webcrypto } = require('node:crypto');
globalThis.crypto ??= webcrypto; // Node 18 does not define it by itself
const { Session } = require('../core/session');
const surface = require('../core/surface');

const opts = JSON.parse(process.argv[2]);
const app = net.connect(opts.socket);
const tell = (o) => app.write(`${JSON.stringify(o)}\n`);
console.log = console.error = (...a) => tell({ log: a.map((x) => x?.stack || String(x)).join(' ') });
process.on('uncaughtException', (e) => console.error('uncaught', e));
process.on('unhandledRejection', (e) => console.error('unhandled', e));

// Android has no program of its own to run beside the app, so the app is asked to start the
// library, and tells what it knows of the phone's network.
const session = new Session({
  dir: opts.dir, device: opts.device ? `android:${opts.device}` : null, downloads: opts.downloads, host: opts.host, platform: 'Android',
  ...(opts.port ? { udpPort: opts.port, tcpPorts: Array.from({ length: 9 }, (_, i) => opts.port + i) } : {}),
  tailnet: { control: opts.control, launch: (settings) => { tell({ wan: settings }); return () => {}; } },
});
if (session.net) session.net.net = opts.net;
const common = session.actions();
const actions = {
  ...common,
  settings: () => ({ ...common.settings(), downloads: '' }),
  sendBase64: async (room, name, data) => { await session.node.sendBytes(room, name, Buffer.from(data, 'base64')); },
  filePath: (id) => session.node?.state.files[id] || null,
  fileName: (id) => session.node?.store.byId.get(id)?.m.file?.name || null,
  network: (n) => { session.net?.setNet(n); },
};

const ringing = new Map(); // room -> the session last rung for
let last = null; // the call whose notice is up
session.on('node', (node) => {
  const on = () => session.node === node; // one that was signed out may still be finishing something
  surface.events(node, (...event) => { if (on()) tell({ event }); });
  node.on('news', (m, count) => {
    if (!on()) return;
    // A call that is ringing right now has its own notice.
    if (m.kind !== 'call' || Date.now() - m.ts > 60000) {
      const notify = surface.notice(node, m, count);
      tell({ notify });
      tell({ event: ['banner', { ...notify, focused: true }] }); // for when the app is open
    }
  });
  node.on('signal', (from, d) => {
    if (d.k === 'in' && d.ring && ringing.get(d.room) !== d.session) {
      ringing.set(d.room, d.session);
      last = { room: d.room, from };
      tell({ ring: { room: d.room, who: node.state.people[from]?.name || 'Someone', video: d.video === true } });
    } else if (d.k === 'out' && last?.room === d.room && last.from === from) {
      last = null;
      tell({ ringEnd: d.room });
    }
  });
});
for (const e of ['link', 'reset', 'problem']) session.on(e, (...a) => tell({ event: [e, ...a] }));
const ready = session.start().then(() => tell({ started: true }));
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
