// A private Tailscale network for a test, and what it takes to be on it.
const { spawn } = require('node:child_process');
const path = require('node:path');
const { launcher } = require('../src/link');

const exe = process.platform === 'win32' ? '.exe' : '';

async function testnet(ip) {
  const p = spawn(path.join(__dirname, '..', '.cache', 'wan', `testnet${exe}`), ip ? [ip] : [], { stdio: ['ignore', 'pipe', 'inherit'] });
  const control = await new Promise((resolve, reject) => { p.stdout.once('data', (d) => resolve(String(d).trim())); p.once('error', reject); });
  const get = (what) => fetch(`${control}${what}`);
  return { control, get, launch: launcher(false), stop: () => p.kill('SIGKILL'), pause: () => p.kill('SIGSTOP'), resume: () => p.kill('SIGCONT') };
}
module.exports = { testnet };
