// The Android shell's side of window.lan. On a desktop the preload script has already made it.
if (!window.lan) {
  const waiting = new Map();
  let n = 0;
  let listener = () => {};
  const call = (name) => (...args) => new Promise((resolve, reject) => {
    waiting.set(++n, { resolve, reject });
    Shell.call(n, name, JSON.stringify(args));
  });
  window.shellReply = (id, r) => {
    const w = waiting.get(id);
    waiting.delete(id);
    if (r.error) w?.reject(new Error(r.error)); else w?.resolve(r.value);
  };
  window.shellEvent = (args) => listener(...args);
  const names = ['view', 'page', 'sendText', 'logCall', 'saveGroup', 'deleteGroup', 'leaveGroup', 'removeRoom', 'deleteMessage', 'removePerson', 'restorePerson', 'quit', 'download', 'open', 'reveal', 'markRead', 'setName', 'addAddress',
    'signal', 'settings', 'setAutostart', 'pickFiles', 'unpick', 'sendPaths', 'attention', 'microphone', 'badge', 'inCall', 'loud', 'link', 'signIn', 'signOut', 'ice', 'camera'];
  window.lan = Object.fromEntries(names.map((x) => [x, call(x)]));
  const sendBase64 = call('sendBase64');
  lan.sendBytes = (room, name, bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return sendBase64(room, name, btoa(s));
  };
  lan.sendFiles = async (room, files) => { for (const f of files) await lan.sendBytes(room, f.name, new Uint8Array(await f.arrayBuffer())); };
  lan.fileUrl = (id) => `/file/${id}`;
  lan.platform = 'android';
  lan.on = (fn) => { listener = fn; };
}
