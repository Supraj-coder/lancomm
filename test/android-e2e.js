// The Android app in an emulator and the desktop app beside it, on the build computer.
// Needs: build/android.sh --test, an emulator, and the packaged desktop app on HOST. With
// COMM_PRODUCT=wan it is WANComm, and the private network's program must be there too.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const { HOST, DIR, SDK } = process.env; // user@host, its working folder, and its SDK with the emulator
if (!HOST || !DIR || !SDK) throw new Error('Set HOST, DIR and SDK.');
const SERIAL = process.env.SERIAL || 'emulator-5590';
const ADB = `ANDROID_ADB_SERVER_PORT=5139 ${SDK}/platform-tools/adb -s ${SERIAL}`;
const shots = process.env.SHOTS;
const product = require('../src/product');
const { wan } = product;
const PKG = product.appId;
const MAIN = `${PKG}/in.lancomm.app.MainActivity`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ssh = (cmd, opts = {}) => execFileSync('ssh', ['-o', 'BatchMode=yes', HOST, cmd], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const adb = (cmd, opts) => ssh(`${ADB} ${cmd}`, opts);

async function until(label, fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) { console.log('ok  ', label); return v; }
    if (Date.now() > end) throw new Error(`never happened: ${label}, but ${JSON.stringify(v)}`);
    await sleep(200);
  }
}
async function attach(name, port) {
  let page;
  await until(`${name} opens`, async () => { page = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.url.endsWith('index.html'))).catch(() => null); return page; });
  const ws = new WebSocket(page.webSocketDebuggerUrl.replace(/\/\/[^/]+/, `//127.0.0.1:${port}`));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let n = 0;
  const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') console.log(name, 'ERROR', m.params.exceptionDetails.exception?.description); };
  const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await cdp('Runtime.enable');
  if (name === 'desktop') await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  const run = async (js) => {
    const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${js} })()`, awaitPromise: true, returnByValue: true });
    if (r.result?.exceptionDetails) throw new Error(`${name}: ${r.result.exceptionDetails.exception?.description}`);
    return r.result.result.value;
  };
  await until(`${name} has its view`, () => run('return typeof link === "object" && !!link && (!link.open || !!view && $("log").children.length > 0)'));
  return { run, cdp, name };
}
const goTo = (a, who) => a.run(`const b = [...document.querySelectorAll('#rooms > button')].find((b) => b.querySelector('.name').textContent === ${JSON.stringify(who)}); if (!b) throw new Error('no room'); b.click(); await new Promise((r) => setTimeout(r, 300));`);
const say = (a, t) => a.run(`$('text').value = ${JSON.stringify(t)}; $('composer').requestSubmit();`);
const sees = (a, t) => () => a.run(`return $('log').textContent.includes(${JSON.stringify(t)})`);
const audio = (a) => a.run(`const p = [...(Calls.mine?.peers.values() || [])][0]; if (!p) return {}; const v = { state: p.pc.connectionState }; (await p.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'audio') { v.energy = s.totalAudioEnergy; v.packets = s.packetsReceived; } }); return v;`);
const shot = (f) => { if (shots) fs.writeFileSync(path.join(shots, f), adb('exec-out screencap -p', { encoding: 'buffer' })); };
const forward = () => adb(`shell 'p=$(pidof ${PKG}); grep -o "webview_devtools_remote_$p" /proc/net/unix || true'`).trim();

// On the private network, whose address both the phone and the desktop can reach.
let control = '';
const PORT = 48850; // away from a real LANComm on that computer
function network() {
  ssh(`cd ${DIR}; setsid nohup ./testnet $(ip -4 route get 1.1.1.1 | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p') > net.log 2>&1 < /dev/null & echo $! > ${DIR}/net.pid`);
  for (let i = 0; i < 20 && !control; i++) { ssh('sleep 0.3'); control = ssh(`head -1 ${DIR}/net.log`).trim(); }
}
const useNetwork = () => {
  if (wan) {
    // The browser's own welcome would stand in front of the sign-in page.
    adb(`exec-in tee /data/local/tmp/chrome-command-line`, { stdio: 'pipe', input: 'chrome --disable-fre --no-first-run --no-default-browser-check\n' });
    adb(`shell 'am set-debug-app --persistent com.android.chrome; am force-stop com.android.chrome'`);
  }
  adb(`shell run-as ${PKG} mkdir -p shared_prefs`);
  adb(`exec-in run-as ${PKG} tee shared_prefs/app.xml`, { stdio: 'pipe', input: `<map><string name="control">${control}</string><int name="port" value="${wan ? 0 : PORT}"/><boolean name="asked" value="true"/></map>\n` });
};
async function enter(a, name) {
  if (!wan) return a.run(`$('welcomeName').value = '${name}'; $('welcomeAuto').checked = false; $('welcome').querySelector('button').click();`);
  await until(`${a.name} asks to sign in`, () => a.run(`return link.state === 'NeedsLogin' && !$('signin').hidden`), 40000);
  if (a.name === 'phone') shot('phone-welcome.png');
  await a.run(`$('signAuto').checked = false; $('signBtn').click();`);
  await until(`${a.name} is signed in`, () => a.run(`return typeof view === 'object' && !!view && $('signin').hidden && link.state === 'Running'`), 40000);
  await a.run(`await lan.setName('${name}')`);
}

let last = '';
(async () => {
  if (wan) network();
  adb(`install -r ${DIR}/${product.name}-test.apk`);
  adb(`shell pm clear ${PKG}`);
  useNetwork();
  await sleep(2500); // Android takes the old window away a moment later, and a new one with it
  adb(`shell 'pm grant ${PKG} android.permission.RECORD_AUDIO; pm grant ${PKG} android.permission.POST_NOTIFICATIONS; pm grant ${PKG} android.permission.CAMERA; cmd deviceidle whitelist +${PKG}; logcat -c; am start -n ${MAIN}'`);
  ssh(`rm -rf ${DIR}/home; mkdir -p ${DIR}/home; cd ${DIR}; COMM_PRODUCT=${wan ? 'wan' : 'lan'} WANCOMM_CONTROL=${control} LANCOMM_PORT=${PORT} LANCOMM_QUIET=1 LANCOMM_HOME=${DIR}/home setsid nohup desk/${product.name}-linux-x64/${product.id} --remote-debugging-port=9351 --ozone-platform=headless --disable-gpu --no-sandbox --use-fake-device-for-media-stream --use-fake-ui-for-media-stream > desk.log 2>&1 < /dev/null & echo $! > ${DIR}/desk.pid`);
  let sock = '';
  await until('the phone app runs', async () => (sock = forward()));
  adb(`forward tcp:9352 localabstract:${sock}`);
  const tunnel = spawn('ssh', ['-o', 'BatchMode=yes', '-N', '-L', '9351:127.0.0.1:9351', '-L', '9352:127.0.0.1:9352', HOST], { stdio: 'ignore' });
  process.on('exit', () => tunnel.kill());

  const [desk, phone] = await Promise.all([attach('desktop', 9351), attach('phone', 9352)]);
  if (!wan) shot('phone-welcome.png');
  await enter(desk, 'Desk');
  await enter(phone, 'Phone');
  if (wan) adb(`shell am start -n ${MAIN}`); // back from the browser
  console.log('     phone settings', JSON.stringify(await phone.run('return await lan.settings()')));
  // The emulator sits behind its own small network, so the first hello needs the address.
  if (!wan) await phone.run(`await lan.addAddress('10.0.2.2')`);
  for (const [a, n] of [[desk, 'Phone'], [phone, 'Desk']]) await until(`${a.name} sees ${n} online`, () => a.run(`return view.people.some((p) => p.name === '${n}' && p.status === 'online')`), 40000);

  await say(phone, 'Hello from the phone');
  await until('the desktop sees it', sees(desk, 'Hello from the phone'));
  await goTo(phone, 'Desk'); await goTo(desk, 'Phone');
  await say(desk, 'Hello phone, see https://example.com');
  await until('the phone sees the reply', sees(phone, 'Hello phone'));
  await until('an open conversation counts as read', () => phone.run(`return view.rooms[room].unread === 0`));
  await until('and it is marked read', sees(desk, 'Read'));

  const png = fs.readFileSync(path.join(__dirname, '../src/ui/icon.png')).toString('base64');
  const bytes = `Uint8Array.from(atob('${png}'), (c) => c.charCodeAt(0))`;
  await desk.run(`await lan.sendBytes(room, 'plan.png', ${bytes})`);
  await until('a picture reaches the phone and is shown', () => phone.run(`const i = document.querySelector('#log img'); return !!i && i.naturalWidth > 0`));
  await phone.run(`await lan.sendBytes(room, 'photo.png', ${bytes})`);
  await until('a file reaches the desktop, though it cannot dial the phone', () => desk.run(`return rows.some((r) => r.file?.name === 'photo.png' && r.file.state === 'here')`));
  await phone.run(`await lan.reveal(rows.find((r) => r.file).id)`);
  await until('it is saved to Downloads', async () => adb(`shell ls /sdcard/Download/${product.name}`).includes('plan.png'));
  shot('phone-chat.png');

  await desk.run(`await Calls.join(room)`);
  await until('the phone rings', () => phone.run(`return !$('ring').hidden`));
  shot('phone-ringing.png');
  await phone.run(`$('accept').click()`);
  await until('the phone hears the desktop', async () => { const v = await audio(phone); if (!(v.state === 'connected' && v.energy > 0.0001)) { last = JSON.stringify(v); return false; } return true; }).catch(async (e) => { throw new Error(`${e.message} ${last} ${await phone.run(`const p = [...(Calls.mine?.peers.values() || [])][0]; const o = []; (await p.pc.getStats()).forEach((s) => { if (/candidate/.test(s.type)) o.push([s.type, s.candidateType, s.address, s.port, s.state, s.url].join(' ')); }); return o.join('; ') + p.pc.iceConnectionState + p.pc.iceGatheringState + JSON.stringify(Calls.mine.ice.iceServers.map((i) => i.urls));`)}`); });
  await until('the desktop receives the phone', async () => { const v = await audio(desk); return v.state === 'connected' && v.packets > 50; });
  assert.match(adb(`shell dumpsys activity services ${PKG}`), /types=0x0*90/, 'the service may use the microphone in the background');
  shot('phone-call.png');
  adb('shell input keyevent HOME');
  const before = (await audio(desk)).packets;
  await sleep(6000);
  assert.ok((await audio(desk)).packets > before + 200, 'sound still flows with the app in the background');
  console.log('ok   the call carries on in the background');
  await desk.run('Calls.leave()');
  await until('hanging up ends it on the phone', () => phone.run('return !Calls.mine'));

  adb(`shell am start -n ${MAIN}`); await sleep(800);
  await phone.run(`await Calls.join(room, true)`);
  await until('the desktop is video called', () => desk.run(`return $('ringText').textContent === 'Phone is video calling'`));
  await desk.run(`$('acceptVideo').click()`);
  const sight = (a) => a.run(`const p = [...(Calls.mine?.peers.values() || [])][0]; let n = 0; if (p) (await p.pc.getStats()).forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') n = s.framesDecoded; }); return n > 15 && [...document.querySelectorAll('#stage figure:not(.me) video')].some((v) => v.videoWidth > 0);`);
  await until('the phone sees the desktop', () => sight(phone), 30000);
  await until('the desktop sees the phone', () => sight(desk), 30000);
  assert.match(adb(`shell dumpsys activity services ${PKG}`), /types=0x0*d0/i, 'the service may use the camera as well');
  shot('phone-video.png');
  await phone.run(`await Calls.flip()`);
  assert.equal(await phone.run(`return Calls.mine.facing + !!Calls.mine.cam`), 'environmenttrue', 'the other camera');
  await until('and it still sees the phone', () => sight(desk));
  await phone.run('Calls.leave()');
  await until('the video call ends for both', () => desk.run('return !Calls.mine'));
  adb('shell input keyevent HOME'); await sleep(500);

  await say(desk, 'Are you there');
  await until('a message in the background makes a notification', async () => adb('shell dumpsys notification --noredact').includes('Are you there'));
  assert.equal(await phone.run(`return (await lan.view()).rooms[room].unread`), 1, 'and stays unread');
  adb('shell input keyevent POWER');
  await sleep(1000);
  await desk.run(`await Calls.join(room)`);
  await until('a call with the screen off makes a ringing notification', async () => adb('shell dumpsys notification --noredact').includes('Desk is calling'));
  await desk.run('Calls.leave()');
  await until('which goes away when the caller gives up', async () => !adb('shell dumpsys notification --noredact').includes('Desk is calling'));
  adb('shell input keyevent WAKEUP'); adb('shell wm dismiss-keyguard');

  adb(`shell am start -n ${MAIN}`);
  await sleep(800);
  const g = await desk.run(`return await lan.saveGroup({ name: 'Trip', members: [view.people.find((p) => p.status === 'online').id] })`);
  await until('a group reaches the phone', () => phone.run(`return view.groups.some((x) => x.name === 'Trip')`));
  await desk.run(`await lan.deleteGroup('${g}')`);
  await until('and goes when its owner deletes it', () => phone.run('return !view.groups.length'));
  await phone.run('showList()');
  await sleep(300);
  shot('phone-list.png');
  const id = await phone.run('return view.me.id');
  if (wan) {
    // Off the network and back, as when Wi-Fi gives way to mobile data.
    adb('shell svc wifi disable; ' + `${ADB} shell svc data disable`);
    await until('the phone knows it has no connection', () => phone.run(`return link.state !== 'Running' || !view.people.some((p) => p.status === 'online')`), 60000);
    await say(phone, 'written with no network');
    adb('shell svc wifi enable; ' + `${ADB} shell svc data enable`);
    await goTo(desk, 'Phone');
    await until('what was written arrives once it is back', sees(desk, 'written with no network'), 60000);

    // Started where Tailscale cannot be reached. Announcements do not get out of the emulator's own
    // small network, so the phone is given the desktop's address as if they had met on this one.
    ssh(`kill $(cat ${DIR}/net.pid); rm -f ${DIR}/net.pid`);
    adb(`shell am force-stop ${PKG}`);
    const file = adb(`shell run-as ${PKG} find . -name state.json`).trim().split('\n').find((f) => f.includes('accounts'));
    const state = JSON.parse(adb(`exec-out run-as ${PKG} cat ${file}`));
    const [them] = Object.values(state.people);
    assert.equal(them.member, true, 'the phone knows the desktop as a member');
    Object.assign(them, { local: { ip: new URL(control).hostname, port: PORT }, seen: Date.now() });
    adb(`exec-in run-as ${PKG} tee ${file}`, { stdio: 'pipe', input: JSON.stringify(state) });
    adb(`shell am start -n ${MAIN}`);
    await until('the phone app starts without Tailscale', async () => (sock = forward()));
    adb(`forward tcp:9352 localabstract:${sock}`);
    const off = await attach('phone', 9352);
    await until('and finds the desktop on the local network', () => off.run(`return typeof view === 'object' && !!view && view.people.length === 1 && view.people[0].near && view.people[0].status === 'online'`), 40000);
    assert.equal(await off.run('return view.me.id'), id, 'as the same person');
    assert.equal(await off.run('return view.people[0].email'), them.email);
    await goTo(off, 'Desk');
    await say(off, 'without the internet');
    await until('a message arrives over it', sees(desk, 'without the internet'));
    await off.run('await Calls.join(room)');
    await until('the desktop rings', () => desk.run(`return !$('ring').hidden`));
    await desk.run(`$('accept').click()`);
    for (const x of [off, desk]) await until(`${x.name} hears the other`, async () => { const v = await audio(x); return v.state === 'connected' && v.packets > 50; });
    await sleep(500);
    shot('phone-without-tailscale.png');
    await off.run('Calls.leave()');
  }
  if (!wan) {
  adb(`uninstall ${PKG}`);
  adb(`install ${DIR}/${product.name}-test.apk`);
  useNetwork();
  adb(`shell 'pm grant ${PKG} android.permission.RECORD_AUDIO; pm grant ${PKG} android.permission.POST_NOTIFICATIONS; am start -n ${MAIN}'`);
  await until('the app opens after a reinstall', async () => (sock = forward()));
  adb(`forward tcp:9352 localabstract:${sock}`);
  const again = await attach('phone', 9352);
  assert.equal(await again.run('return view.me.id'), id, 'the phone is the same person after a reinstall');
  await again.run(`$('welcomeName').value = 'Phone'; $('welcomeAuto').checked = false; $('welcome').querySelector('button').click(); await lan.addAddress('10.0.2.2');`);
  await until('it is back online', () => desk.run(`return view.people.some((p) => p.status === 'online')`));
  assert.equal(await desk.run('return view.people.length'), 1, 'and the desktop still lists one phone');
  console.log('ok   one phone, one person');
  }
  const log = adb(`logcat -d -s LANComm:* AndroidRuntime:E`).split('\n').filter((l) => / [EW] /.test(l));
  assert.deepEqual(log, [], 'no errors in the phone log');
  console.log('ALL PASSED');
})().catch((e) => {
  console.error('FAILED', e.message);
  try { shot('phone-failed.png'); console.error(adb(`logcat -d -s LANComm:* AndroidRuntime:E DEBUG:* chromium:* | tail -40`)); } catch { /* no phone */ }
  process.exitCode = 1;
}).finally(() => { try { ssh(`kill $(cat ${DIR}/desk.pid ${DIR}/net.pid 2>/dev/null); rm -f ${DIR}/net.pid`); } catch { /* gone */ } process.exit(); });
