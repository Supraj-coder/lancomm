// A person is a device. Their key is worked out from the device's own id, so it is the same
// after a reinstall, and their id is the hash of the public key, so nobody can speak as
// someone else. The display name is only a label.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const FORMAT = 2;
const ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'); // of P-256

const idOfKey = (spkiDer) => crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 32);

function keyFromDevice(device, salt) {
  const bytes = Buffer.from(crypto.hkdfSync('sha256', device, salt, 'lancomm-device-key-1', 48));
  const d = Buffer.from(((BigInt(`0x${bytes.toString('hex')}`) % (ORDER - 1n)) + 1n).toString(16).padStart(64, '0'), 'hex');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  return crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: d.toString('base64url'), x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } });
}

// What was said under an identity that is no longer used is put aside, not deleted.
function putAside(dir) {
  const names = ['identity.json', 'messages.jsonl', 'state.json', 'files'].filter((f) => fs.existsSync(path.join(dir, f)));
  const old = path.join(dir, `earlier-${Date.now()}`);
  let kept = {};
  try { const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); kept = { name: s.name, settings: s.settings }; } catch { /* nothing to keep */ }
  fs.mkdirSync(old, { recursive: true });
  for (const f of names) fs.renameSync(path.join(dir, f), path.join(old, f));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(kept), { mode: 0o600 });
}

async function make(dir, device, salt) {
  const { generate } = require('selfsigned');
  const privateKey = device ? keyFromDevice(device, salt) : crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pems = await generate([{ name: 'commonName', value: 'lancomm' }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256', notAfterDate: new Date(Date.now() + 20 * 365 * 864e5),
    keyPair: { privateKey: key, publicKey: crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }) },
  });
  const raw = { format: FORMAT, key, cert: pems.cert };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(raw), { mode: 0o600 });
  return raw;
}

// anew: another device is using this same identity (a copied disk, or a second account on
// one computer), so this one takes a different one.
async function loadIdentity(dir, device, anew = false) {
  const file = path.join(dir, 'identity.json');
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run, or damaged */ }
  if (raw && (raw.format !== FORMAT || anew)) { putAside(dir); raw = null; }
  raw ??= await make(dir, device, anew ? crypto.randomBytes(16) : Buffer.alloc(0));
  const privateKey = crypto.createPrivateKey(raw.key);
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return {
    id: idOfKey(spki), key: raw.key, cert: raw.cert, pub: spki.toString('base64'),
    sign: (text) => crypto.sign('sha256', Buffer.from(text), privateKey).toString('base64'),
  };
}

function peerIdOfSocket(socket) {
  const cert = socket.getPeerCertificate();
  if (!cert || !cert.raw) return null;
  const pub = new crypto.X509Certificate(cert.raw).publicKey;
  return idOfKey(pub.export({ type: 'spki', format: 'der' }));
}

function verify(id, pub, text, sig) {
  try {
    const der = Buffer.from(pub, 'base64');
    if (idOfKey(der) !== id) return false;
    const key = crypto.createPublicKey({ key: der, type: 'spki', format: 'der' });
    return crypto.verify('sha256', Buffer.from(text), key, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

module.exports = { loadIdentity, peerIdOfSocket, verify };
