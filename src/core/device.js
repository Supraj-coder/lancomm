// The id the system itself gives this device. It outlives reinstalling the app, so the same
// device is always the same person. It is never sent anywhere.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function deviceId() {
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    let id;
    if (process.platform === 'linux') id = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    if (process.platform === 'darwin') id = /"IOPlatformUUID" = "([^"]+)"/.exec(run('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice']))?.[1];
    if (process.platform === 'win32') id = /MachineGuid\s+REG_SZ\s+(\S+)/.exec(run(`${process.env.SystemRoot || 'C:\\Windows'}\\System32\\reg.exe`, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64']))?.[1];
    return id && id.length >= 8 ? `${process.platform}:${id}` : null;
  } catch {
    return null;
  }
}

module.exports = { deviceId };
