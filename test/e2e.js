// Runs three real copies of the app on this computer and drives their windows: discovery,
// messages, files, a group, music, and calls with sound and pictures measured at the far end.
// Usage: node test/e2e.js [path to a packaged app]. With COMM_PRODUCT=wan it is WANComm, on a
// private Tailscale network.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const root = path.join(__dirname, '..');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lancomm-e2e-'));
const shots = process.env.SHOTS;
const packaged = process.argv[2];
const wan = process.env.COMM_PRODUCT === 'wan';
let net;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const apps = [];
let finished = false;
process.on('exit', () => { if (!finished) { console.error('FAILED: the test ended before its end'); process.exitCode = 1; } });

async function until(label, fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) { console.log('ok  ', label); return v; }
    if (Date.now() > end) throw new Error(`never happened: ${label}`);
    await sleep(150);
  }
}

async function open(name, port, env = {}) {
  const home = path.join(base, name);
  fs.mkdirSync(home, { recursive: true });
  const bin = packaged || path.join(root, 'node_modules/electron/dist', { win32: 'electron.exe', darwin: 'Electron.app/Contents/MacOS/Electron' }[process.platform] || 'electron');
  const args = [...(packaged ? [] : [root]), `--remote-debugging-port=${port}`, ...(process.platform === 'linux' && !process.env.E2E_DISPLAY ? ['--ozone-platform=headless'] : []), '--disable-gpu', '--no-sandbox',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
  const proc = spawn(bin, args, { env: { ...process.env, LANCOMM_HOME: home, LANCOMM_PORT: '48800', ...(net && { WANCOMM_CONTROL: net.control }), ...env }, stdio: ['ignore', 'ignore', fs.openSync(path.join(base, `${name}.log`), 'a')] });
  const app = { name, proc, home };
  proc.on('exit', (code, signal) => { if (!app.expected) console.error(`${name}'s app ended by itself: ${code ?? signal}`); });
  apps.push(app);
  let page;
  for (let i = 0; i < 300 && !page; i++) {
    page = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page' && t.url.endsWith('index.html'))).catch(() => null);
    if (!page) await sleep(100);
  }
  if (!page) throw new Error(`${name} did not open: ${fs.readFileSync(path.join(base, `${name}.log`), 'utf8').slice(-800)}`);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let n = 0;
  const waiting = new Map();
  app.errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') app.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') app.errors.push(m.params.entry.text);
  };
  app.cdp = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await app.cdp('Runtime.enable');
  await app.cdp('Log.enable');
  await app.cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  app.run = async (js) => {
    let late;
    const r = await Promise.race([
      app.cdp('Runtime.evaluate', { expression: `(async () => { ${js} })()`, awaitPromise: true, returnByValue: true }),
      new Promise((_, no) => { late = setTimeout(() => no(new Error(`${name} never answered: ${js.slice(0, 80)}`)), 45000); }),
    ]).finally(() => clearTimeout(late));
    if (r.result?.exceptionDetails) throw new Error(`${name}: ${r.result.exceptionDetails.exception?.description}`);
    return r.result.result.value;
  };
  app.shot = async (file) => {
    if (!shots) return;
    const r = await app.cdp('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(shots, file), Buffer.from(r.result.data, 'base64'));
  };
  await until(`${name} is ready`, () => app.run('return typeof view === "object" && !!view || typeof link === "object" && !!link && !link.open'));
  return app;
}

const say = (a, text) => a.run(`$('text').value = ${JSON.stringify(text)}; $('composer').requestSubmit();`);
const goTo = async (a, name) => {
  const click = `const b = [...document.querySelectorAll('#rooms > button')].find((b) => b.querySelector('.name').textContent === ${JSON.stringify(name)}); b?.click(); return !!b`;
  for (let i = 0; !(await a.run(click)); i++) { if (i > 25) throw new Error(`no room ${name}`); await sleep(200); }
  await sleep(200);
};
// The receipt under the last message of mine.
const receipt = (a, text) => () => a.run(`return [...document.querySelectorAll('#log .receipt')].at(-1)?.textContent === ${JSON.stringify(text)}`);
const sees = (a, text) => () => a.run(`return $('log').textContent.includes(${JSON.stringify(text)})`);
// WANComm where Tailscale cannot be reached at all: those who know each other go on over the local network.
async function withoutTailscale(all) {
  const people = await all[0].run(`return view.people.map((p) => [p.id, p.email]).sort()`);
  await Promise.all(all.map((x) => { x.expected = true; const over = new Promise((r) => x.proc.once('exit', r)); x.proc.kill(); return over; }));
  net.stop();
  await sleep(1500);
  const [a, b] = await Promise.all([['Asha', 9345], ['Bilal', 9346]].map(([n, p]) => open(n, p)));
  for (const x of [a, b]) await until(`${x.name} finds the other without Tailscale`, () => x.run(`return view.people.filter((p) => p.near && p.status === 'online').length === 1`));
  assert.deepEqual(await a.run(`return view.people.map((p) => [p.id, p.email]).sort()`), people, 'they are the same people');
  await until('Asha is told so', () => a.run(`return !$('linkNote').hidden && $('linkNote').textContent.includes('One person on this network')`));
  await goTo(a, 'Bilal'); await goTo(b, 'Asha');
  assert.match(await a.run(`return $('roomSub').textContent`), /^Online on this network, \S+@/);
  await say(a, 'The internet is down');
  await until('a message is read without Tailscale', receipt(a, 'Read'));
  await a.run(`await Calls.join(room, true)`);
  await until('a video call rings without Tailscale', () => b.run(`return !$('acceptVideo').hidden && !!Calls.ringing`));
  await b.run(`$('acceptVideo').click()`);
  for (const x of [a, b]) {
    await until(`${x.name} hears it`, async () => (await audio(x)).some((v) => v.state === 'connected' && v.energy > 0.0001 && v.packets > 50));
    await until(`${x.name} sees it`, async () => (await pictures(x)).some((v) => v.frames > 20 && v.wide > 0));
  }
  const { ip, by } = (await audio(a))[0];
  console.log('     media address', ip);
  assert.ok(!by.includes('relay'), 'and goes straight, not through Tailscale');
  await a.shot('without-tailscale.png');
  await a.run(`Calls.leave()`);
  await until('and it ends for both', () => b.run(`return !Calls.mine`));
  for (const x of [a, b]) assert.deepEqual(x.errors, [], `${x.name} logged errors`);
}

const audio = (a) => a.run(`let out = []; for (const p of Calls.mine?.peers.values() || []) { let v = { state: p.pc.connectionState, energy: 0, packets: 0 }; (await p.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') { v.energy = s.totalAudioEnergy; v.packets = s.packetsReceived; } if (s.type === 'remote-candidate') { v.ip = s.address; (v.by ??= []).push(s.candidateType); } }); out.push(v); } return out;`);

// Pictures that arrived from each of the others, and whether they are on show.
const pictures = (a) => a.run(`let out = []; for (const [id, p] of Calls.mine?.peers || []) { let v = { frames: 0, wide: 0 }; (await p.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') { v.frames = s.framesDecoded; v.packets = s.packetsReceived; } }); v.wide = document.querySelector('#stage figure[data-id="' + id + '"] video')?.videoWidth || 0; out.push(v); } return out;`);

// The strongest tone in each channel of the music that arrives.
const tones = (x) => x.run(`const s = Music.heard?.audio.srcObject; if (!s || Music.heard.state !== 'connected') return ''; const c = new AudioContext(); const two = c.createChannelSplitter(2); c.createMediaStreamSource(s).connect(two);
  const ears = [0, 1].map((n) => { const m = c.createAnalyser(); m.fftSize = 4096; two.connect(m, n); return m; }); await new Promise((r) => setTimeout(r, 600));
  const out = ears.map((m) => { const b = new Uint8Array(m.frequencyBinCount); m.getByteFrequencyData(b); const top = b.indexOf(Math.max(...b)); return b[top] > 100 ? Math.round(top * c.sampleRate / 4096 / 100) * 100 : 0; }); await c.close(); return out.join();`);

// Asha plays, the others listen. The sound of the computer itself is stood in for by a tone on
// the left and another on the right, as a machine that runs tests may have none.
async function music(a, b, c) {
  for (const x of [a, b, c]) await goTo(x, 'Everyone');
  await a.run(`navigator.mediaDevices.getDisplayMedia = async () => { const c = new AudioContext(); const both = c.createChannelMerger(2); [500, 1500].forEach((hz, n) => { const o = c.createOscillator(); o.frequency.value = hz; o.connect(both, 0, n); o.start(); }); const to = c.createMediaStreamDestination(); both.connect(to); return to.stream; };`);
  await a.run(`$('playBtn').click()`);
  assert.equal(await a.run(`return $('play').open + ' ' + $('playTitle').textContent`), 'true Play music to Everyone');
  await sleep(200); await a.shot('music-start.png');
  await a.run(`$('play').querySelector('button.primary').click()`);
  for (const x of [b, c]) await until(`${x.name} is offered the music`, () => x.run(`return !$('musicBar').hidden && $('musicText').textContent === 'Asha is playing music' && $('musicBtn').textContent === 'Listen' && $('playBtn').hidden`));
  assert.ok(await b.run(`return !Music.heard`), 'and hears none until they ask for it');
  for (const x of [b, c]) await x.run(`$('musicBtn').click()`);
  for (const x of [b, c]) await until(`${x.name} hears it, left and right`, async () => await tones(x) === '500,1500');
  await until('Asha sees how many listen', () => a.run(`return $('musicNote').textContent === '2 listening' && !Music.host.quiet`));
  await until('and so does Bilal', () => b.run(`return $('musicNote').textContent === '2 listening'`));
  await a.shot('music-play.png'); await b.shot('music-listen.png');
  await b.run(`$('volume').value = 0.3; $('volume').oninput()`);
  assert.equal(await b.run(`return Music.heard.audio.volume`), 0.3);
  // What cannot be told apart from the music must not reach the listeners.
  await a.run(`await Calls.join(view.people.find((p) => p.name === 'Bilal').room)`);
  assert.equal(await a.run(`return Music.host.held + ' ' + Music.host.track.enabled + ' ' + $('musicNote').textContent`), 'true false On hold while you are in a call.');
  await until('a call holds the music', async () => await tones(c) === '0,0');
  await a.run(`Calls.leave()`);
  await until('and it goes on after the call', async () => await tones(c) === '500,1500');
  await b.run(`Music.heard.pc.close(); Object.assign(Music.heard, { state: 'failed', asked: 0 })`);
  await until('a broken connection is made again', async () => await tones(b) === '500,1500');
  await b.run(`$('musicBtn').click()`);
  await until('one who stops listening is no longer sent it', () => a.run(`return Music.host.peers.size === 1 && $('musicNote').textContent === '1 listening'`));
  await a.run(`$('musicBtn').click()`);
  await until('it ends for all when Asha stops', async () => await c.run(`return !Music.heard && $('musicBar').hidden && $('toast').textContent === 'Asha stopped the music.'`) && await b.run(`return $('musicBar').hidden`));
}

(async () => {
  if (wan) net = await require('./testnet').testnet();
  const [a, b, c] = await Promise.all([['Asha', 9341], ['Bilal', 9342], ['Chitra', 9343]].map(([n, p]) => open(n, p)));
  for (const x of [a, b, c]) {
    if (wan) {
      await until(`${x.name} is asked to sign in`, () => x.run(`return !$('signin').hidden && link.state === 'NeedsLogin'`));
      if (x === a) await a.shot('signin.png');
      await x.run(`$('signAuto').checked = false; $('signBtn').click();`);
      await until(`${x.name} is in`, () => x.run(`return typeof view === 'object' && !!view?.me.name && $('signin').hidden`));
      await x.run(`await lan.setName('${x.name}')`);
      continue;
    }
    assert.ok(await x.run(`return $('welcome').open`), 'the welcome opens on first run');
    await x.run(`$('welcomeName').value = '${x.name}'; $('welcomeAuto').checked = false; $('welcome').querySelector('button').click();`);
  }
  for (const x of [a, b, c]) await until(`${x.name} sees the other two online`, () => x.run(`return view.people.filter((p) => p.status === 'online' && ['Asha','Bilal','Chitra'].includes(p.name)).length === 2`));

  await say(a, 'Good morning, everyone. Agenda: https://example.com/agenda');
  await until('Bilal sees the message to everyone', sees(b, 'Good morning, everyone'));
  await until('Chitra sees it too', sees(c, 'Good morning, everyone'));

  await goTo(a, 'Bilal'); await goTo(b, 'Asha');
  await say(a, '<img src=x onerror=alert(1)> is shown as text');
  await until('a direct message arrives as plain text', sees(b, '<img src=x'));
  await until('and is marked read, as Bilal has it open', receipt(a, 'Read'));
  await goTo(b, 'Everyone');
  await say(a, 'While you look elsewhere');
  await until('a message in a chat Bilal has not open is received', receipt(a, 'Received'));
  await sleep(700);
  assert.ok(await receipt(a, 'Received')(), 'and not read');
  await goTo(b, 'Asha');
  await until('and read once it is opened', receipt(a, 'Read'));
  assert.ok(!(await sees(c, 'is shown as text')()));

  // What is pasted waits for Send, can be taken back, and goes with the text.
  const paste = (names) => a.run(`const d = new DataTransfer(); for (const n of ${JSON.stringify(names)}) d.items.add(new File(['words in ' + n], n, { type: 'text/plain' })); $('text').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));`);
  await paste(['keep.txt', 'drop.txt']);
  await sleep(700);
  assert.equal(await a.run(`return document.querySelectorAll('#files .waiting').length + ' ' + rows.some((r) => r.file)`), '2 false', 'pasted files wait');
  await a.shot('waiting.png');
  await a.run(`document.querySelectorAll('#files button')[1].click(); $('text').value = 'With a file'; $('text').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }))`);
  await until('Enter sends the pasted file', () => b.run(`return rows.some((r) => r.file?.name === 'keep.txt' && r.file.state === 'here') && $('log').textContent.includes('With a file')`));
  assert.equal(await a.run(`return $('files').hidden + ' ' + rows.some((r) => r.file?.name === 'drop.txt')`), 'true false', 'and only that one');
  await a.run(`await lan.sendBytes(room, 'chart.png', Uint8Array.from(atob('${fs.readFileSync(path.join(root, 'src/ui/icon.png')).toString('base64')}'), (c) => c.charCodeAt(0)))`);
  await until('a picture arrives and is shown', () => b.run(`const i = document.querySelector('#log img'); return !!i && i.naturalWidth > 0`));

  // News from a conversation that is not open shows on top, and leads there.
  await b.run(`await openRoom('everyone'); banner({ room: ${JSON.stringify(await b.run("return view.people.find((p) => p.name === 'Asha').room"))}, title: 'Asha', body: 'over here', focused: true })`);
  assert.equal(await b.run(`return $('banner').hidden + ' ' + $('banner').textContent.includes('over here')`), 'false true');
  await b.shot('banner.png');
  await b.run(`$('banner').click(); await new Promise((r) => setTimeout(r, 400))`);
  assert.equal(await b.run(`return $('banner').hidden + ' ' + roomName(room)`), 'true Asha');

  await a.run(`await lan.saveGroup({ name: 'Design', members: view.people.filter((p) => ['Bilal','Chitra'].includes(p.name)).map((p) => p.id) })`);
  await until('the group reaches Chitra', () => c.run(`return view.groups.some((g) => g.name === 'Design')`));

  await a.run(`await Calls.join(room)`);
  await until('Bilal\'s app rings', () => b.run(`return !$('ring').hidden && $('ringText').textContent === 'Asha is calling'`));
  await b.shot('ringing.png');
  assert.ok(await c.run(`return $('ring').hidden`), 'nobody else rings');
  await b.run(`$('accept').click()`);
  for (const x of [a, b]) await until(`${x.name} hears sound`, async () => (await audio(x)).some((v) => v.state === 'connected' && v.energy > 0.0001 && v.packets > 50));
  console.log('     media address', (await audio(a))[0].ip);
  await a.shot('call.png');
  await b.run(`Calls.mute(true)`);
  await until('muting shows on the other side', () => a.run(`return $('callBar').textContent.includes('Bilalmuted') || $('callBar').textContent.includes('Bilal muted')`));
  await b.run(`Calls.leave()`);
  await until('hanging up ends the call for both', () => a.run(`return !Calls.mine`));

  await a.run(`await Calls.join(room, true)`);
  await until('a video call rings as one', () => b.run(`return $('ringText').textContent === 'Asha is video calling' && !$('acceptVideo').hidden`));
  await b.run(`$('accept').click()`);
  const moving = async (x, n) => { const p = await pictures(x); return p.filter((v) => v.frames > 20 && v.wide > 0).length === n; };
  await until('Bilal sees Asha', () => moving(b, 1));
  assert.equal((await a.run(`return [...$('stage').children].map((f) => f.dataset.id === view.me.id)`)).join(), 'true', 'and shows no picture, having answered without');
  await b.run(`await Calls.camera(true)`);
  await until('Asha sees Bilal once he turns his camera on', () => moving(a, 1));
  await sleep(300); await a.shot('video.png');
  await b.run(`await Calls.camera(false)`);
  await until('and not once it is off', () => a.run(`return $('stage').children.length === 1`));
  assert.ok((await audio(a)).some((v) => v.state === 'connected'), 'the call goes on');
  assert.ok(await b.run(`return !Calls.mine.cam && !Calls.mine.picture`), 'the camera is let go');
  await a.run(`Calls.leave()`);
  await until('the pictures go with the call', () => b.run(`return !Calls.mine && $('stage').hidden`));
  assert.ok(await a.run(`return $('log').textContent.includes('started a video call')`));

  await music(a, b, c);

  for (const x of [a, b, c]) await goTo(x, 'Design');
  await a.run(`await Calls.join(room)`);
  await until('the group call rings Chitra', () => c.run(`return !!Calls.ringing`));
  await b.run(`await Calls.join(room)`); await c.run(`$('accept').click()`);
  for (const x of [a, b, c]) await until(`${x.name} hears both others`, async () => (await audio(x)).filter((v) => v.state === 'connected' && v.energy > 0.0001).length === 2);
  await Promise.all([a, b, c].map((x) => x.run(`await Calls.camera(true)`)));
  for (const x of [a, b, c]) await until(`${x.name} sees both others`, () => moving(x, 2));
  assert.ok(await a.run(`return [...Calls.mine.peers.values()].every((p) => p.pc.getTransceivers().find((t) => t.receiver.track.kind === 'video').sender.getParameters().encodings[0].maxBitrate === 1.5e6)`), 'the upload is shared among them');
  await a.shot('group-video.png');
  await say(c, 'Joining from my desk'); await until('chat works during the call', sees(a, 'Joining from my desk'));
  await a.shot('group-call.png');
  const at = (width, height, mobile) => a.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  await say(a, 'Here is the plan');
  await until('a group message says how many received or read it', () => a.run(`return / (by [12] of 2|by all)/.test($('log').textContent)`));
  await a.run(`$('log').querySelector('button.receipt').click()`);
  await until('and names them', () => a.run(`return /(Read|Received) by .*(Bilal|Chitra)/.test($('toast').textContent)`));
  await at(1080, 720, false); await sleep(200); await a.shot('wide.png');
  await at(400, 780, true); await sleep(200); await a.shot('narrow.png');
  await a.run('showList()'); await sleep(200); await a.shot('narrow-list.png');
  await a.run(`document.body.classList.remove('list'); await Calls.camera(false)`); await b.run(`await Calls.camera(false)`); await c.run(`await Calls.camera(false)`); await a.cdp('Emulation.clearDeviceMetricsOverride', {});
  await a.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }); await sleep(200); await a.shot('dark.png');
  await a.cdp('Emulation.setEmulatedMedia', { features: [] });
  await a.run(`Calls.leave()`);
  await until('the call carries on after its starter leaves', async () => (await audio(b)).filter((v) => v.state === 'connected').length === 1 && !(await a.run('return !!Calls.mine')));
  await b.run(`Calls.leave()`); await c.run(`Calls.leave()`);

  await say(c, 'A slip of the finger'); await until('Asha sees it', sees(a, 'A slip of the finger'));
  await c.run(`const li = [...document.querySelectorAll('#log li.mine')].find((x) => x.textContent.includes('A slip')); li.querySelector('.time .link').click(); $('confirmYes').click();`);
  await until('a message taken back disappears for others', async () => !(await sees(a, 'A slip of the finger')()));

  // The window under strain.
  const everyone = async () => (await a.run(`return (await lan.view()).rooms.everyone.unread`));
  await a.run(`const p = refresh(); openRoom('everyone'); await p;`);
  assert.equal(await a.run(`return room`), 'everyone');
  await goTo(a, 'Design');
  await a.run(`const dm = view.people.find((p) => p.name === 'Bilal').room; const all = [refresh(), refresh(), openRoom(dm), refresh()]; await Promise.all(all); if (room !== dm) throw new Error('thrown out of the chat into ' + room);`);
  await a.run(`$('text').value = 'only once'; $('composer').requestSubmit(); $('composer').requestSubmit(); $('text').value = 'the next one';`);
  await until('pressing Enter twice sends once', sees(a, 'only once'));
  await sleep(300);
  assert.deepEqual(await a.run(`return [rows.filter((r) => r.text === 'only once').length, $('text').value]`), [1, 'the next one']);
  await a.run(`$('text').value = ''; await sendAll(room, [])`);
  assert.ok(await a.run(`return !!$('attach').querySelector('svg')`), 'the attach button keeps its icon');
  await goTo(a, 'Everyone');
  const began = Date.now();
  await c.run(`for (let i = 1; i <= 600; i++) await lan.sendText('everyone', 'line ' + i)`);
  const sent = Date.now() - began;
  await until('600 messages at once are shown', sees(a, 'line 600'));
  console.log(`     in ${Date.now() - began} ms, of which sending ${sent}, ${await a.run('return rows.length')} kept on screen`);
  assert.ok(Date.now() - began < 8000);
  await until('and read', async () => !(await everyone()));
  await a.run(`$('log').scrollTop = 0`);
  await until('older ones come back on scrolling up', () => a.run(`$('log').scrollTop = 0; return rows.some((r) => r.text === 'line 300')`));
  await at(400, 780, true);
  await a.run('showList()');
  await say(b, 'For later');
  await goTo(b, 'Everyone'); await say(b, 'Unseen on the phone');
  await until('a message while the phone shows its list is unread', async () => (await everyone()) === 1);
  await a.run('window.before = true; setTimeout(() => location.reload(), 50)');
  await until('the window can start over', () => a.run('return !window.before && !!view').catch(() => false));
  await sleep(700);
  assert.equal(await everyone(), 1, 'and still is after the app starts again');
  await a.cdp('Emulation.clearDeviceMetricsOverride', {});
  await goTo(a, 'Design'); await goTo(b, 'Design');

  await b.run(`$('removeBtn').click()`);
  assert.equal(await b.run(`return $('confirmYes').textContent`), 'Delete group');
  await sleep(200); await b.shot('member-delete.png');
  await b.run(`$('confirmYes').click()`);
  await until('Bilal leaves the group', () => b.run(`return !view.groups.length && room === 'everyone'`));
  await until('and the others see it', () => c.run(`return view.groups[0].members.length === 2`));
  await a.shot('group.png');
  await a.run(`$('removeBtn').click()`); await sleep(200); await a.shot('delete-group.png');
  assert.equal(await a.run(`return $('confirmYes').textContent`), 'Delete group');
  await a.run(`$('confirmYes').click()`);
  await until('the owner deletes the group', () => a.run(`return !view.groups.length`));
  await until('it goes from Chitra too, even while it is open', () => c.run(`return !view.groups.length && room === 'everyone'`));
  await goTo(b, 'Asha');

  const gone = new Promise((r) => b.proc.once('exit', r));
  b.expected = true;
  b.proc.kill();
  await gone;
  await goTo(a, 'Bilal');
  await until('Bilal shows as offline', () => a.run(`return $('notice').textContent.includes('offline')`));
  await say(a, 'See this when you are back');
  await until('it is waiting', receipt(a, 'Waiting'));
  await a.shot('offline.png');
  const b2 = await open('Bilal', 9344);
  await until('the waiting message is received', receipt(a, 'Received'));
  await goTo(b2, 'Asha');
  await until('and read', receipt(a, 'Read'));
  assert.equal(await a.run(`return view.people.filter((p) => p.name === 'Bilal').length`), 1, 'one Bilal after the restart');
  await until('and read after the restart', sees(b2, 'See this when you are back'));
  await goTo(a, 'Chitra');
  await goTo(c, 'Asha');
  await a.run(`$('removeBtn').click()`); await sleep(200); await a.shot('remove-person.png');
  await a.run(`$('confirmYes').click()`);
  await until('Asha removes Chitra from the list, though Chitra is online', () => a.run(`return ![...document.querySelectorAll('#rooms .name')].some((x) => x.textContent === 'Chitra') && room === 'everyone'`));
  const lists = (x, name) => () => x.run(`return [...document.querySelectorAll('#rooms .name')].some((e) => e.textContent.startsWith('${name}'))`);
  await until('and Asha goes from the list Chitra sees', async () => !(await lists(c, 'Asha')()));
  await a.run(`$('settingsBtn').click()`); await sleep(300); await a.shot('removed-people.png');
  await a.run(`$('removed').querySelector('button').click()`);
  await until('and restores them', lists(a, 'Chitra'));
  await until('so Chitra sees Asha again', lists(c, 'Asha'));
  await a.run(`$('settings').close()`);
  await a.run(`$('settingsBtn').click()`); await sleep(300); await a.shot('settings.png');

  for (const x of [a, b, c, b2]) assert.deepEqual(x.errors, [], `${x.name} logged errors`);
  if (net) await withoutTailscale([a, b2, c]);
  console.log('ALL PASSED');
})().catch((e) => { console.error('FAILED', e.message); process.exitCode = 1; for (const x of apps) if (x.errors?.length) console.error(x.name, x.errors); }).finally(async () => {
  finished = true;
  // Until they are gone, their ports are not free for the next run.
  await Promise.all(apps.map((x) => { x.expected = true; if (x.proc.exitCode !== null || x.proc.signalCode) return null; const over = new Promise((r) => x.proc.once('exit', r)); x.proc.kill(); return Promise.race([over, sleep(8000)]); }));
  net?.stop();
  await sleep(500);
  if (!process.exitCode) fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); else console.error('logs in', base);
  process.exit();
});
