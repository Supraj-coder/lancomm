const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (name) => async (...args) => {
  const r = await ipcRenderer.invoke('lan', name, ...args);
  if (r.error) throw new Error(r.error);
  return r.value;
};
const names = ['view', 'page', 'sendText', 'sendBytes', 'logCall', 'saveGroup', 'deleteGroup', 'leaveGroup', 'removeRoom', 'deleteMessage', 'removePerson', 'restorePerson', 'quit', 'download', 'open', 'reveal', 'markRead', 'setName',
  'addAddress', 'signal', 'settings', 'setAutostart', 'attention', 'microphone', 'badge', 'inCall', 'link', 'signIn', 'signOut', 'ice', 'camera'];
const api = Object.fromEntries(names.map((n) => [n, call(n)]));
const sendPaths = call('sendPaths');
// A file on the disk is sent from there; a copied picture has only its bytes.
api.sendFiles = async (room, files) => {
  for (const f of files) {
    const path = webUtils.getPathForFile(f);
    await (path ? sendPaths(room, [path]) : api.sendBytes(room, f.name, new Uint8Array(await f.arrayBuffer())));
  }
};
api.platform = 'desktop';
api.fileUrl = (id) => `lanfile://${id}/`;
api.on = (fn) => ipcRenderer.on('lan', (_e, type, ...args) => fn(type, ...args));
contextBridge.exposeInMainWorld('lan', api);
