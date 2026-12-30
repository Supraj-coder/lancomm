// With --latest, the last GitHub release is fetched into dist first.
// Hands out the installers to the office: open the printed address on any computer here.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { lanInterfaces } = require('../src/core/discovery');
const { name } = require('../src/product');

const dist = path.join(__dirname, '..', 'dist');
const PORT = 47809; // inside the range the Ubuntu package opens
if (process.argv.includes('--latest')) {
  fs.mkdirSync(dist, { recursive: true });
  require('node:child_process').execFileSync('gh', ['release', 'download', '--dir', dist, '--clobber'], { stdio: 'inherit', cwd: path.join(__dirname, '..') });
}
const byVersion = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const files = fs.existsSync(dist) ? fs.readdirSync(dist).filter((f) => f.startsWith(`${name}-`) && /\.(exe|zip|deb|apk)$/.test(f)).sort(byVersion) : [];
if (!files.length) { console.error('Nothing to share yet. Run: npm run build'); process.exit(1); }

const help = {
  'Android.apk': ['Android', 'Open it and allow your browser to install apps when asked. Then allow notifications, the microphone and running in the background, so calls reach you.'],
  'Windows.exe': ['Windows', 'Run it. If Windows says it protected your PC, choose More info, then Run anyway.'],
  'Mac-Apple-silicon.zip': ['Mac (M1 or later)', `Unzip, move ${name} to Applications and open it. When macOS refuses, go to System Settings, Privacy &amp; Security, and choose Open Anyway. Allow local network access when asked.`],
  'Mac-Intel.zip': ['Mac (Intel)', 'Same steps as for other Macs.'],
  'Ubuntu.deb': ['Ubuntu or Debian', 'In a terminal, in the folder you saved it to: <code>sudo apt install ./FILE</code>'],
};
const page = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>Get ${name}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;max-width:620px;margin:8vh auto;padding:0 20px}section{margin:28px 0}a{font-size:18px;font-weight:600}p{margin:4px 0}</style>
<h1>Get ${name}</h1><p>Chat, files and calls between your devices.</p>
${Object.entries(help).map(([end, [name, how]]) => { const f = files.filter((x) => x.endsWith(end)).at(-1); return f ? `<section><a href="/${f}">Download for ${name}</a><p>${how.replace('FILE', f)}</p></section>` : ''; }).join('')}`;

http.createServer((req, res) => {
  const f = files.find((x) => req.url === `/${x}`);
  if (f) {
    const file = path.join(dist, f);
    res.writeHead(200, { 'content-type': f.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/octet-stream', 'content-length': fs.statSync(file).size, 'content-disposition': `attachment; filename="${f}"` });
    return fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
  res.writeHead(req.url === '/' ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url === '/' ? page : 'Not found');
}).listen(PORT, () => {
  console.log('Open this on any computer in the office. Press Ctrl+C when everyone has it.');
  for (const i of lanInterfaces()) console.log(`  http://${i.address}:${PORT}`);
});
