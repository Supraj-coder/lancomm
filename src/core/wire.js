// Length-prefixed JSON frames on a socket. A handler may take the socket over for raw bytes.
const MAX_FRAME = 4 * 1024 * 1024;

function writeFrame(socket, obj) {
  if (socket.destroyed || !socket.writable) return false;
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  socket.write(Buffer.concat([head, body]));
  return true;
}

// onFrame(obj) returns true to stop framing; what is left on the socket is then raw.
function readFrames(socket, onFrame) {
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (len > MAX_FRAME) return socket.destroy(new Error('frame too large'));
      if (buf.length < 4 + len) return;
      let obj;
      try {
        obj = JSON.parse(buf.subarray(4, 4 + len).toString());
        if (!obj || typeof obj !== 'object') throw new Error('not an object');
      } catch (e) {
        return socket.destroy(e);
      }
      buf = buf.subarray(4 + len);
      if (onFrame(obj) === true) {
        socket.removeListener('data', onData);
        socket.pause();
        if (buf.length) socket.unshift(buf);
        return;
      }
    }
  };
  socket.on('data', onData);
}

module.exports = { writeFrame, readFrames };
