// Builds every installer from Linux: Windows .exe, Mac .zip (Apple silicon and Intel), Ubuntu/Debian .deb.
// Usage: npm run build [-- win mac linux]
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const cache = path.join(root, '.cache');
const dist = path.join(root, 'dist');
const { version } = require('../package.json');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'], ...opts });
const wanted = process.argv.slice(2);
const want = (t) => !wanted.length || wanted.includes(t);

const base = {
  dir: root, out: path.join(cache, 'packed'), overwrite: true, asar: true, name: 'LANComm', executableName: 'LANComm', appVersion: version,
  appBundleId: 'in.lancomm.app', ...(fs.existsSync(path.join(cache, 'zips')) ? { electronZipDir: path.join(cache, 'zips') } : {}), quiet: true,
  ignore: [/^\/(build|test|dist|android|src\/android|\.cache|\.git)(\/|$)/, /^\/(README\.md|\.gitignore)$/],
};

async function win(packager) {
  const [dir] = await packager({ ...base, tmpdir: path.join(cache, 'tmp-win'), platform: 'win32', arch: 'x64', icon: path.join(__dirname, 'icon.ico'), win32metadata: { CompanyName: 'LANComm', FileDescription: 'LANComm' } });
  const local = path.join(cache, 'nsis/root/usr');
  const nsis = fs.existsSync(local) ? local : '/usr'; // apt install nsis
  run(path.join(nsis, 'bin/makensis'), ['-V2', `-DVERSION=${version}`, `-DSRC=${dir}`, `-DICON=${path.join(__dirname, 'icon.ico')}`,
    `-DOUT=${path.join(dist, `LANComm-${version}-Windows.exe`)}`, path.join(__dirname, 'windows.nsi')], { env: { ...process.env, NSISDIR: path.join(nsis, 'share/nsis') } });
}

async function mac(packager) {
  await Promise.all([['arm64', 'Mac-Apple-silicon'], ['x64', 'Mac-Intel']].map(async ([arch, label]) => {
    const [dir] = await packager({
      ...base, tmpdir: path.join(cache, `tmp-mac-${arch}`), platform: 'darwin', arch, icon: path.join(__dirname, 'icon.icns'),
      extendInfo: {
        NSMicrophoneUsageDescription: 'LANComm uses the microphone for voice calls.',
        NSLocalNetworkUsageDescription: 'LANComm finds and connects to the other computers in your office.',
      },
    });
    const app = path.join(dir, 'LANComm.app');
    // An ad-hoc signature: Apple silicon will not run a changed app without one.
    run(path.join(cache, 'rcodesign/bin'), ['sign', app], { stdio: 'ignore' });
    const out = path.join(dist, `LANComm-${version}-${label}.zip`);
    fs.rmSync(out, { force: true });
    run('zip', ['-qry', out, 'LANComm.app'], { cwd: dir });
  }));
}

async function linux(packager) {
  const [dir] = await packager({ ...base, tmpdir: path.join(cache, 'tmp-linux'), platform: 'linux', arch: 'x64', executableName: 'lancomm' });
  const pkg = path.join(cache, 'deb');
  fs.rmSync(pkg, { recursive: true, force: true });
  const put = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(pkg, file)), { recursive: true });
    fs.writeFileSync(path.join(pkg, file), text, { mode });
  };
  fs.mkdirSync(path.join(pkg, 'opt'), { recursive: true });
  run('cp', ['-a', dir, path.join(pkg, 'opt/LANComm')]);
  run('chmod', ['-R', 'u+w,go-w,a+rX', path.join(pkg, 'opt')]);
  put('usr/share/applications/lancomm.desktop', '[Desktop Entry]\nType=Application\nName=LANComm\nComment=Office chat, files and calls\nExec=/opt/LANComm/lancomm %U\nIcon=lancomm\nCategories=Network;InstantMessaging;\nStartupWMClass=LANComm\n');
  fs.mkdirSync(path.join(pkg, 'usr/share/icons/hicolor/512x512/apps'), { recursive: true });
  fs.copyFileSync(path.join(root, 'src/ui/icon.png'), path.join(pkg, 'usr/share/icons/hicolor/512x512/apps/lancomm.png'));
  put('etc/ufw/applications.d/lancomm', '[LANComm]\ntitle=LANComm\ndescription=Office chat, files and calls\nports=47800:47809/tcp|47800:47899/udp\n');
  put('opt/LANComm/apparmor-profile', 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile lancomm "/opt/LANComm/lancomm" flags=(unconfined) {\n  userns,\n}\n');
  put('DEBIAN/control', `Package: lancomm\nVersion: ${version}\nSection: net\nPriority: optional\nArchitecture: amd64\nMaintainer: LANComm <lancomm@localhost>\nDepends: libgtk-3-0 | libgtk-3-0t64, libnss3, libxss1, libasound2 | libasound2t64, libgbm1, libxtst6, libnotify4, xdg-utils\nDescription: Office chat, files and voice calls over the local network\n Works between the computers it is installed on, with no server.\n`);
  put('DEBIAN/conffiles', '/etc/ufw/applications.d/lancomm\n');
  // A copy left running would keep the old version alive after an update.
  put('DEBIAN/preinst', '#!/bin/sh\nset -e\npkill -x lancomm || true\n', 0o755);
  put('DEBIAN/postinst', `#!/bin/sh
set -e
chmod 4755 /opt/LANComm/chrome-sandbox
# Ubuntu 24.04 and later need a profile before the app may use its sandbox.
if [ -d /etc/apparmor.d ] && apparmor_parser --skip-kernel-load --debug /opt/LANComm/apparmor-profile >/dev/null 2>&1; then
  cp /opt/LANComm/apparmor-profile /etc/apparmor.d/lancomm
  apparmor_parser --replace --write-cache --skip-cache /etc/apparmor.d/lancomm || true
fi
# Let the other computers on private networks reach LANComm. Does not turn the firewall on.
if command -v ufw >/dev/null 2>&1; then
  for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do ufw allow from "$net" to any app LANComm >/dev/null || true; done
fi
`, 0o755);
  put('DEBIAN/prerm', `#!/bin/sh
set -e
if [ "$1" = remove ]; then
  pkill -x lancomm || true
  if command -v ufw >/dev/null 2>&1; then
    for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do ufw delete allow from "$net" to any app LANComm >/dev/null || true; done
  fi
  if [ -f /etc/apparmor.d/lancomm ]; then apparmor_parser --remove /etc/apparmor.d/lancomm || true; rm -f /etc/apparmor.d/lancomm; fi
fi
`, 0o755);
  run('dpkg-deb', ['--root-owner-group', '-Zxz', '-z6', '--build', pkg, path.join(dist, `LANComm-${version}-Ubuntu.deb`)]);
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
  const mine = { win: /Windows/, mac: /Mac/, linux: /Ubuntu/ }[jobs[0][0]];
  for (const f of fs.readdirSync(dist).filter((x) => mine.test(x))) console.log(`${(fs.statSync(path.join(dist, f)).size / 1048576).toFixed(0)} MB  dist/${f}`);
})().catch((e) => { console.error(e); process.exit(1); });
