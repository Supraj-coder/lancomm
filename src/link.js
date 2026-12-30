// The program in wan/ that keeps a desktop app on Tailscale, and what the Tailscale that is
// installed on the computer itself, if any, says about whose it is.
const { spawn, execFile } = require('node:child_process');
const path = require('node:path');

const exe = process.platform === 'win32' ? '.exe' : '';
const program = (packaged) => (packaged ? path.join(process.resourcesPath, `wancomm-link${exe}`) : path.join(__dirname, '..', '.cache', 'wan', `${process.platform}-${process.arch}`, `wancomm-link${exe}`));

const launcher = (packaged) => (settings, ended) => {
  // On Windows a program started the usual way is killed in the same moment as the app, before
  // it can close its connections, and the others would go on seeing this person for a while.
  const p = spawn(program(packaged), { detached: process.platform === 'win32', stdio: ['pipe', 'ignore', settings.debug ? (settings.told ? 'pipe' : 'inherit') : 'ignore'], windowsHide: true });
  if (settings.debug && settings.told) p.stderr.on('data', settings.told);
  p.on('error', (e) => { console.error('tailscale:', e.message); ended(); });
  p.on('exit', ended);
  p.stdin.on('error', () => {});
  p.stdin.write(`${JSON.stringify(settings)}\n`);
  // It ends by itself when the app lets go of it, once it has closed what was open.
  return () => { setTimeout(() => p.kill(), 3000).unref(); };
};

// Signing in with the same account is what puts people in the same place, so it is shown.
function deviceLogin() {
  const places = { darwin: ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'], win32: ['C:\\Program Files\\Tailscale\\tailscale.exe'] }[process.platform] || ['tailscale'];
  const ask = (cmd) => new Promise((resolve) => {
    execFile(cmd, ['status', '--json', '--peers=false'], { timeout: 5000, env: { ...process.env, TAILSCALE_BE_CLI: '1' }, windowsHide: true, maxBuffer: 8 << 20 }, (e, out) => {
      try { const s = JSON.parse(out); resolve(s.BackendState === 'Running' && !s.Self.Tags?.length ? s.User[s.Self.UserID].LoginName : ''); } catch { resolve(''); }
    });
  });
  return places.reduce((found, cmd) => found.then((x) => x || ask(cmd)), Promise.resolve(''));
}

module.exports = { launcher, deviceLogin };
