// Two apps from one codebase. LANComm finds people on the local network. WANComm finds them on
// the Tailscale network its user signs in to, wherever they are. Everything above that is the
// same. The build writes the one it makes into product.json; COMM_PRODUCT picks it otherwise.
const { version, wancommVersion } = require('../package.json');
const products = {
  lan: { id: 'lancomm', name: 'LANComm', version, wan: false },
  wan: { id: 'wancomm', name: 'WANComm', version: wancommVersion, wan: true },
};
const product = products[process.env.COMM_PRODUCT || require('./product.json').product];
module.exports = { ...product, appId: `in.${product.id}.app` };
