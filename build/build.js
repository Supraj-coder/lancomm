// Builds every installer from Linux: Windows .exe, Mac .zip (Apple silicon and Intel), Ubuntu/Debian .deb.
// Usage: npm run build [-- win mac linux]   COMM_PRODUCT=wan builds WANComm, after build/wan.sh for each system.
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const cache = path.join(root, '.cache');
const dist = path.join(root, 'dist');
const { id, name: NAME, version, appId, wan } = require('../src/product');
const look = wan ? path.join(__dirname, 'wan') : __dirname;
const about = wan ? 'Chat, files, voice and video calls over your Tailscale network' : 'Office chat, files and calls';
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'], ...opts });
const wanted = process.argv.slice(2);
const want = (t) => !wanted.length || wanted.includes(t);

const base = {
  dir: root, out: path.join(cache, 'packed'), overwrite: true, asar: true, name: NAME, executableName: NAME, appVersion: version,
  appBundleId: appId, ...(fs.existsSync(path.join(cache, 'zips')) ? { electronZipDir: path.join(cache, 'zips') } : {}), quiet: true,
  ignore: [/^\/(build|test|dist|wan|android|src\/android|\.cache|\.git|\.github)(\/|$)/, /^\/((README|INSTALL)\.md|\.gitignore)$/],
  // What the copy is, in its own files.
  afterCopy: [({ buildPath }) => {
    fs.writeFileSync(path.join(buildPath, 'src/product.json'), `${JSON.stringify({ product: wan ? 'wan' : 'lan' })}\n`);
    const pkg = JSON.parse(fs.readFileSync(path.join(buildPath, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(buildPath, 'package.json'), JSON.stringify({ ...pkg, name: id, productName: NAME, version, description: about }, null, 2));
    if (wan) fs.copyFileSync(path.join(look, 'icon.png'), path.join(buildPath, 'src/ui/icon.png'));
  }],
};
// WANComm's Tailscale program, beside the app.
const link = (target) => {
  if (!wan) return {};
  const file = path.join(cache, 'wan', target, target.startsWith('win32') ? 'wancomm-link.exe' : 'wancomm-link');
  if (!fs.existsSync(file)) throw new Error(`First: build/wan.sh ${target}`);
  return { extraResource: [file] };
};

async function win(packager) {
  const [dir] = await packager({ ...base, ...link('win32-x64'), tmpdir: path.join(cache, 'tmp-win'), platform: 'win32', arch: 'x64', icon: path.join(look, 'icon.ico'), win32metadata: { CompanyName: NAME, FileDescription: NAME } });
  const local = path.join(cache, 'nsis/root/usr');
  const nsis = fs.existsSync(local) ? local : '/usr'; // apt install nsis
  run(path.join(nsis, 'bin/makensis'), ['-V2', `-DVERSION=${version}`, `-DSRC=${dir}`, `-DICON=${path.join(look, 'icon.ico')}`, `-DNAME=${NAME}`, `-DID=${appId}`, ...(wan ? ['-DLINK=wancomm-link.exe'] : []),
    `-DOUT=${path.join(dist, `${NAME}-${version}-Windows.exe`)}`, path.join(__dirname, 'windows.nsi')], { env: { ...process.env, NSISDIR: path.join(nsis, 'share/nsis') } });
}

async function mac(packager) {
  await Promise.all([['arm64', 'Mac-Apple-silicon'], ['x64', 'Mac-Intel']].map(async ([arch, label]) => {
    const [dir] = await packager({
      ...base, ...link(`darwin-${arch}`), tmpdir: path.join(cache, `tmp-mac-${arch}`), platform: 'darwin', arch, icon: path.join(look, 'icon.icns'),
      extendInfo: {
        NSMicrophoneUsageDescription: `${NAME} uses the microphone for calls.`,
        NSCameraUsageDescription: `${NAME} uses the camera for video calls.`,
        NSAudioCaptureUsageDescription: `${NAME} takes this computer's sound when you play music to others.`,
        NSLocalNetworkUsageDescription: wan ? `${NAME} connects straight to your other devices when they are nearby.` : `${NAME} finds and connects to the other computers in your office.`,
      },
    });
    const app = path.join(dir, `${NAME}.app`);
    // An ad-hoc signature: Apple silicon will not run a changed app without one.
    run(path.join(cache, 'rcodesign/bin'), ['sign', app], { stdio: 'ignore' });
    const out = path.join(dist, `${NAME}-${version}-${label}.zip`);
    fs.rmSync(out, { force: true });
    run('zip', ['-qry', out, `${NAME}.app`], { cwd: dir });
  }));
}

async function linux(packager) {
  const [dir] = await packager({ ...base, ...link('linux-x64'), tmpdir: path.join(cache, 'tmp-linux'), platform: 'linux', arch: 'x64', executableName: id });
  const pkg = path.join(cache, 'deb');
  fs.rmSync(pkg, { recursive: true, force: true });
  const put = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
    fs.writeFileSync(path.join(pkg, file), text, { mode });
  };
  fs.mkdirSync(path.join(pkg, 'opt'), { recursive: true });
  run('cp', ['-a', dir, path.join(pkg, `opt/${NAME}`)]);
  run('chmod', ['-R', 'u+w,go-w,a+rX', path.join(pkg, 'opt')]);
  put(`usr/share/applications/${id}.desktop`, `[Desktop Entry]\nType=Application\nName=${NAME}\nComment=${about}\nExec=/opt/${NAME}/${id} %U\nIcon=${id}\nCategories=Network;InstantMessaging;\nStartupWMClass=${NAME}\n`);
  fs.mkdirSync(path.join(pkg, 'usr/share/icons/hicolor/512x512/apps'), { recursive: true });
  fs.copyFileSync(path.join(root, wan ? 'build/wan/icon.png' : 'src/ui/icon.png'), path.join(pkg, `usr/share/icons/hicolor/512x512/apps/${id}.png`));
  put(`etc/ufw/applications.d/${id}`, `[${NAME}]\ntitle=${NAME}\ndescription=${about}\nports=${wan ? '47900:47908/tcp|47810:47900/udp' : '47800:47809/tcp|47800:47899/udp'}\n`);
  put(`opt/${NAME}/apparmor-profile`, `abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile ${id} "/opt/${NAME}/${id}" flags=(unconfined) {\n  userns,\n}\n`);
  put('DEBIAN/control', `Package: ${id}\nVersion: ${version}\nSection: net\nPriority: optional\nArchitecture: amd64\nMaintainer: ${NAME} <${id}@localhost>\nDepends: libgtk-3-0 | libgtk-3-0t64, libnss3, libxss1, libasound2 | libasound2t64, libgbm1, libxtst6, libnotify4, xdg-utils\nDescription: ${about}\n Works between the computers it is installed on, with no server.\n`);
  put(`DEBIAN/conffiles`, `/etc/ufw/applications.d/${id}\n`);
  // A copy left running would keep the old version alive after an update.
  put(`DEBIAN/preinst`, `#!/bin/sh\nset -e\npkill -x ${id} || true\n`, 0o755);
  put('DEBIAN/postinst', `#!/bin/sh
set -e
chmod 4755 /opt/${NAME}/chrome-sandbox
# Ubuntu 24.04 and later need a profile before the app may use its sandbox.
if [ -d /etc/apparmor.d ] && apparmor_parser --skip-kernel-load --debug /opt/${NAME}/apparmor-profile >/dev/null 2>&1; then
  cp /opt/${NAME}/apparmor-profile /etc/apparmor.d/${id}
  apparmor_parser --replace --write-cache --skip-cache /etc/apparmor.d/${id} || true
fi
# Let the other computers on private networks reach ${NAME}. Does not turn the firewall on.
if command -v ufw >/dev/null 2>&1; then
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do ufw allow from "$net" to any app ${NAME} >/dev/null || true; done
fi
`, 0o755);
  put('DEBIAN/prerm', `#!/bin/sh
set -e
if [ "$1" = remove ]; then
  pkill -x ${id} || true
  if command -v ufw >/dev/null 2>&1; then
    for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do ufw delete allow from "$net" to any app ${NAME} >/dev/null || true; done
  fi
  if [ -f /etc/apparmor.d/${id} ]; then apparmor_parser --remove /etc/apparmor.d/${id} || true; rm -f /etc/apparmor.d/${id}; fi
fi
`, 0o755);
  run('dpkg-deb', ['--root-owner-group', '-Zxz', '-z6', '--build', pkg, path.join(dist, `${NAME}-${version}-Ubuntu.deb`)]);
  fs.rmSync(pkg, { recursive: true, force: true });
}

(async () => {
  fs.mkdirSync(dist, { recursive: true });
  const { packager } = await import('@electron/packager');
  // Each platform has its own folders, so they build side by side.
  const jobs = Object.entries({ win, mac, linux }).filter(([k]) => want(k));
  if (jobs.length > 1) {
    await Promise.all(jobs.map(([k]) => new Promise((ok, no) => spawn(process.execPath, [__filename, k], { stdio: 'inherit' }).on('exit', (c) => (c ? no(new Error(`${k} build failed`)) : ok())))));
    return;
  }
  await jobs[0][1](packager);
  const mine = { win: 'Windows', mac: 'Mac', linux: 'Ubuntu' }[jobs[0][0]];
  for (const f of fs.readdirSync(dist).filter((x) => x.startsWith(`${NAME}-${version}-${mine}`))) console.log(`${(fs.statSync(path.join(dist, f)).size / 1048576).toFixed(0)} MB  dist/${f}`);
})().catch((e) => { console.error(e); process.exit(1); });
