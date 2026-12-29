const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, protocol, net, shell, dialog, session, nativeImage, systemPreferences } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { Node } = require('./core/node');
const surface = require('./core/surface');
const { deviceId } = require('./core/device');

// Tests run several copies on one computer, each with its own folder.
if (process.env.LANCOMM_HOME) app.setPath('userData', process.env.LANCOMM_HOME);
app.setName('LANComm');
app.setAppUserModelId('in.lancomm.app');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Calls stay inside the network, so the other side needs the real address, not an mDNS alias.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

const PAGE = pathToFileURL(path.join(__dirname, 'ui', 'index.html')).href;
const ICON = path.join(__dirname, 'ui', 'icon.png');
const IMAGE = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
// Opening a received file must never run it, so only kinds that are just looked at are opened
// from here. For any other, its folder is shown.
const OPENS = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|avif|pdf|txt|md|csv|log|json|docx|xlsx|pptx|odt|ods|odp|rtf|mp3|wav|m4a|aac|ogg|opus|flac|mp4|m4v|mov|mkv|avi|webm|zip|7z|rar)$/i;

let win, tray, node, quitting = false;
protocol.registerSchemesAsPrivileged([{ scheme: 'lanfile', privileges: { standard: true, secure: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', show);
  app.on('activate', show);
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => node?.stop());
  app.on('window-all-closed', () => { if (quitting) app.quit(); });
  app.whenReady().then(start).catch((e) => {
    dialog.showErrorBox('LANComm could not start', e.message);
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
  node = new Node({
    ...(port ? { udpPort: port, tcpPorts: Array.from({ length: 9 }, (_, i) => port + i) } : {}),
    discovery: !process.env.LANCOMM_QUIET,
    dir: app.getPath('userData'),
    device: process.env.LANCOMM_HOME ? `test:${process.env.LANCOMM_HOME}` : deviceId(),
    downloads: process.env.LANCOMM_HOME ? path.join(process.env.LANCOMM_HOME, 'downloads') : path.join(app.getPath('downloads'), 'LANComm'),
    host: os.hostname().replace(/\.local$/, ''),
    platform: { win32: 'Windows', darwin: 'Mac', linux: 'Linux' }[process.platform] || process.platform,
  });
  await node.start();

  protocol.handle('lanfile', (req) => {
    const id = new URL(req.url).hostname;
    const file = node.state.files[id];
    const type = file && IMAGE[path.extname(file).toLowerCase()];
    if (!type) return new Response('', { status: 404 });
    return net.fetch(pathToFileURL(file).href).then((r) => new Response(r.body, { headers: { 'content-type': type } }));
  });

  const allowed = (wc, permission) => wc?.getURL() === PAGE && ['media', 'speaker-selection'].includes(permission);
  session.defaultSession.setPermissionRequestHandler((wc, permission, done, details) => done(allowed(wc, permission) && !details.mediaTypes?.includes('video')));
  session.defaultSession.setPermissionCheckHandler((wc, permission) => allowed(wc, permission));

  win = new BrowserWindow({
    width: 1080, height: 720, minWidth: 720, minHeight: 480, show: false, icon: ICON, title: 'LANComm', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
  });
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
  win.webContents.setWebRTCUDPPortRange({ min: 47810, max: 47899 });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.on('focus', () => { win.flashFrame(false); send('focus'); });

  surface.events(node, send);
  node.on('news', notify);
  Object.assign(actions, { ...surface.actions(node), ...actions });

  // A test copy gets no icon beside the real one, where its Quit could be pressed.
  if (!process.env.LANCOMM_HOME) try {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: process.platform === 'darwin' ? 18 : 22 }));
    tray.setToolTip('LANComm');
    tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Open LANComm', click: show }, { label: 'Quit', click: () => app.quit() }]));
    tray.on('click', show);
  } catch { /* no tray on this desktop: opening the app again brings the window back */ }

  await win.loadURL(PAGE);
  if (!process.argv.includes('--hidden') || !node.state.name) win.show();
}

function send(...args) { if (win && !win.isDestroyed()) win.webContents.send('lan', ...args); }

const notices = new Map(); // room -> its last notice, which a newer one replaces
function notify(m, count) {
  if (win.isFocused()) return;
  if (process.env.LANCOMM_HOME && !process.env.E2E_DISPLAY) return; // a test on someone's own computer
  // A call that is ringing right now has its own notice.
  if (m.kind === 'call' && Date.now() - m.ts < 60000) return;
  const { title, body } = surface.notice(node, m, count);
  const n = new Notification({ title, body, icon: ICON });
  n.on('click', () => { show(); send('goto', m.room); });
  notices.get(m.room)?.close();
  notices.set(m.room, n);
  n.show();
  if (process.platform !== 'darwin') win.flashFrame(true);
}

const autostartFile = () => path.join(app.getPath('appData'), 'autostart', 'lancomm.desktop');

const actions = {
  sendBytes: async (room, name, bytes) => { await node.sendBytes(room, String(name), Buffer.from(bytes)); },
  pickFiles: async (room) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
    await actions.sendPaths(room, r.filePaths);
  },
  open: async (id) => {
    const file = node.state.files[id];
    if (!file || !fs.existsSync(file)) throw new Error('This file is no longer on this computer.');
    if (!OPENS.test(file)) return shell.showItemInFolder(file);
    const problem = await shell.openPath(file);
    if (problem) shell.showItemInFolder(file);
  },
  reveal: (id) => { if (node.state.files[id]) shell.showItemInFolder(node.state.files[id]); },
  badge: (n) => { app.setBadgeCount(n); tray?.setToolTip(n ? `LANComm: ${n} unread` : 'LANComm'); },
  attention: (title, body) => {
    show();
    if (process.platform !== 'darwin') win.flashFrame(true);
    new Notification({ title, body, icon: ICON, silent: true }).show();
  },
  microphone: async () => (process.platform === 'darwin' ? systemPreferences.askForMediaAccess('microphone') : true),
  inCall: () => {},
  quit: () => app.quit(),
  settings: () => ({
    ...surface.actions(node).settings(),
    autostart: process.platform === 'linux' ? fs.existsSync(autostartFile()) : app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin,
    version: app.getVersion(),
  }),
  setAutostart: (on) => {
    if (!app.isPackaged) throw new Error('Only the installed app can start with the computer.');
    if (process.platform !== 'linux') return app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
    if (!on) return fs.rmSync(autostartFile(), { force: true });
    fs.mkdirSync(path.dirname(autostartFile()), { recursive: true });
    fs.writeFileSync(autostartFile(), `[Desktop Entry]\nType=Application\nName=LANComm\nExec="${process.execPath}" --hidden\n`);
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
