const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (name) => async (...args) => {
  const r = await ipcRenderer.invoke('lan', name, ...args);
  if (r.error) throw new Error(r.error);
  return r.value;
};
const names = ['view', 'page', 'sendText', 'sendBytes', 'logCall', 'saveGroup', 'deleteGroup', 'leaveGroup', 'removeRoom', 'deleteMessage', 'removePerson', 'restorePerson', 'quit', 'download', 'open', 'reveal', 'markRead', 'setName',
  'addAddress', 'signal', 'settings', 'setAutostart', 'pickFiles', 'attention', 'microphone', 'badge', 'inCall', 'link', 'signIn', 'signOut', 'ice', 'camera'];
const api = Object.fromEntries(names.map((n) => [n, call(n)]));
const sendPaths = call('sendPaths');
api.sendFiles = (room, files) => sendPaths(room, files.map((f) => webUtils.getPathForFile(f)));
api.platform = 'desktop';
api.fileUrl = (id) => `lanfile://${id}/`;
api.on = (fn) => ipcRenderer.on('lan', (_e, type, ...args) => fn(type, ...args));
contextBridge.exposeInMainWorld('lan', api);
