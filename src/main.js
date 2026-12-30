const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, protocol, net, shell, dialog, session, nativeImage, systemPreferences } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const product = require('./product');
const { Session } = require('./core/session');
const { launcher, deviceLogin } = require('./link');
const surface = require('./core/surface');
const { deviceId } = require('./core/device');

// Tests run several copies on one computer, each with its own folder.
if (process.env.LANCOMM_HOME) app.setPath('userData', process.env.LANCOMM_HOME);
app.setName(product.name);
app.setAppUserModelId(product.appId);
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Calls stay inside the network, so the other side needs the real address, not an mDNS alias.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

const PAGE = pathToFileURL(path.join(__dirname, 'ui', 'index.html')).href;
const ICON = path.join(__dirname, 'ui', 'icon.png');
const IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
// Opening a received file must never run it, so only kinds that are just looked at are opened
// from here. For any other, its folder is shown.
const OPENS = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|avif|pdf|txt|md|csv|log|json|docx|xlsx|pptx|odt|ods|odp|rtf|mp3|wav|m4a|aac|ogg|opus|flac|mp4|m4v|mov|mkv|avi|webm|zip|7z|rar)$/i;

let win, tray, session_, quitting = false;
protocol.registerSchemesAsPrivileged([{ scheme: 'lanfile', privileges: { standard: true, secure: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => session_?.stop());
  app.on('window-all-closed', () => { if (quitting) app.quit(); });
  app.whenReady().then(start).catch((e) => {
    dialog.showErrorBox(`${product.name} could not start`, e.message);
    app.exit(1);
  });
}

function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function start() {
  const port = Number(process.env.LANCOMM_PORT); // tests keep off the port the office uses
  session_ = new Session({
    ...(port ? { udpPort: port, tcpPorts: Array.from({ length: 9 }, (_, i) => port + i) } : {}),
    discovery: !process.env.LANCOMM_QUIET,
    dir: app.getPath('userData'),
    device: process.env.LANCOMM_HOME ? `test:${process.env.LANCOMM_HOME}` : deviceId(),
    downloads: process.env.LANCOMM_HOME ? path.join(process.env.LANCOMM_HOME, 'downloads') : path.join(app.getPath('downloads'), product.name),
    host: os.hostname().replace(/\.local$/, ''),
    platform: { win32: 'Windows', darwin: 'Mac', linux: 'Linux' }[process.platform] || process.platform,
    tailnet: { control: process.env.WANCOMM_CONTROL, launch: launcher(app.isPackaged) },
  });
  session_.on('node', (n) => {
    // One that was signed out may still be finishing something.
    surface.events(n, (...a) => { if (session_.node === n) send(...a); });
    n.on('news', (...a) => { if (session_.node === n) notify(...a); });
  });
  for (const e of ['link', 'reset', 'problem']) session_.on(e, (...a) => send(e, ...a));
  session_.on('signed-in', show); // back from the browser

  protocol.handle('lanfile', (req) => {
    const id = new URL(req.url).hostname;
    const file = session_.node?.state.files[id];
    const type = file && IMAGE[path.extname(file).toLowerCase()];
    if (!type) return new Response('', { status: 404 });
    return net.fetch(pathToFileURL(file).href).then((r) => new Response(r.body, { headers: { 'content-type': type } }));
  });

  const allowed = (wc, permission) => wc?.getURL() === PAGE && ['media', 'speaker-selection', 'display-capture'].includes(permission);
  session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(allowed(wc, permission)));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => allowed(wc, permission));
  // Playing music to others takes the sound of this computer. A picture has to come with it, so
  // it is of this window, which lets go of it at once: nobody's screen is ever taken.
  session.defaultSession.setDisplayMediaRequestHandler((req, done) => done(req.frame?.url === PAGE && req.audioRequested ? { video: req.frame, audio: 'loopback' } : null));

  win = new BrowserWindow({
    width: 1080, height: 720, minWidth: 720, minHeight: 480, show: false, icon: ICON, title: product.name, autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
  });
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  win.webContents.setWebRTCUDPPortRange({ min: 47810, max: 47899 });
  win.webContents.on('will-navigate', (e) => { if (e.url !== PAGE) e.preventDefault(); }); // it may only start itself over
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.on('focus', () => { win.flashFrame(false); send('focus'); });

  const common = session_.actions();
  Object.assign(actions, { ...common, ...actions });
  actions.settings = () => ({
    ...common.settings(),
    autostart: process.platform === 'linux' ? fs.existsSync(autostartFile()) : app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin,
    version: product.version,
  });
  if (product.wan) {
    actions.signIn = async () => { const url = await common.signIn(); if (url) await (process.env.WANCOMM_CONTROL ? fetch(url) : shell.openExternal(url)); }; // a test network signs in at once
    if (!process.env.LANCOMM_HOME) deviceLogin().then((login) => { session_.deviceLogin = login; send('link'); });
  }
  await session_.start();

  // A test copy gets no icon beside the real one, where its Quit could be pressed.
  if (!process.env.LANCOMM_HOME) try {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: process.platform === 'darwin' ? 18 : 22 }));
    tray.setToolTip(product.name);
    tray.setContextMenu(Menu.buildFromTemplate([{ label: `Open ${product.name}`, click: show }, { label: 'Quit', click: () => app.quit() }]));
    tray.on('click', show);
  } catch { /* no tray on this desktop: opening the app again brings the window back */ }

  await win.loadURL(PAGE);
  if (!process.argv.includes('--hidden') || !session_.node?.state.name) win.show();
}

function send(...args) { if (win && !win.isDestroyed()) win.webContents.send('lan', ...args); }

const notices = new Map(); // room -> its last notice, which a newer one replaces
function notify(m, count) {
  // A call that is ringing right now has its own notice.
  if (m.kind === 'call' && Date.now() - m.ts < 60000) return;
  const { title, body } = surface.notice(session_.node, m, count);
  // Someone who is looking at the app is told inside it.
  send('banner', { room: m.room, title, body, focused: win.isFocused(), sound: process.platform === 'linux' });
  if (win.isFocused()) return;
  if (process.env.LANCOMM_HOME && !process.env.E2E_DISPLAY) return; // a test on someone's own computer
  const n = new Notification({ title, body, icon: ICON });
  n.on('failed', (e, why) => console.error('notification', why));
  n.on('click', () => { show(); send('goto', m.room); });
  notices.get(m.room)?.close();
  notices.set(m.room, n);
  n.show();
  if (process.platform !== 'darwin') win.flashFrame(true);
}

const autostartFile = () => path.join(app.getPath('appData'), 'autostart', `${product.id}.desktop`);

const actions = {
  sendBytes: async (room, name, bytes) => { await session_.node.sendBytes(room, String(name), Buffer.from(bytes)); },
  open: async (id) => {
    const file = session_.node.state.files[id];
    if (!file || !fs.existsSync(file)) throw new Error('This file is no longer on this computer.');
    if (!OPENS.test(file)) return shell.showItemInFolder(file);
    const problem = await shell.openPath(file);
    if (problem) shell.showItemInFolder(file);
  },
  reveal: (id) => { if (session_.node.state.files[id]) shell.showItemInFolder(session_.node.state.files[id]); },
  badge: (n) => { app.setBadgeCount(n); tray?.setToolTip(n ? `${product.name}: ${n} unread` : product.name); },
  attention: (title, body) => {
    show();
    if (process.platform !== 'darwin') win.flashFrame(true);
    new Notification({ title, body, icon: ICON, silent: true }).show();
  },
  microphone: async () => (process.platform === 'darwin' ? systemPreferences.askForMediaAccess('microphone') : true),
  camera: async () => (process.platform === 'darwin' ? systemPreferences.askForMediaAccess('camera') : true),
  inCall: () => {},
  quit: () => app.quit(),
  setAutostart: (on) => {
    if (!app.isPackaged) throw new Error('Only the installed app can start with the computer.');
    if (process.platform !== 'linux') return app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
    if (!on) return fs.rmSync(autostartFile(), { force: true });
    fs.mkdirSync(path.dirname(autostartFile()), { recursive: true });
    fs.writeFileSync(autostartFile(), `[Desktop Entry]\nType=Application\nName=${product.name}\nExec="${process.execPath}" --hidden\n`);
  },
};

ipcMain.handle('lan', async (e, name, ...args) => {
  if (e.senderFrame?.url !== PAGE || !Object.hasOwn(actions, name)) return { error: 'Not allowed' };
  try {
    return { value: await actions[name](...args) };
  } catch (err) {
    return { error: err.message };
  }
});
