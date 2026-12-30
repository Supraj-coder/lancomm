// What this device remembers: an append-only message log and one small state file.
// Log lines: {m, at, u, v} a message (u: unread, v: read here), {d, p, s} person p received (s: read)
// message d, {r, q} a room was read (q: only its count cleared),
// {g, room, ts} a message removed here, kept by id so that others do not send it back.
const fs = require('node:fs');
const path = require('node:path');
const { name } = require('../product');

const SYNC_WINDOW = 30 * 864e5;
const SYNC_MAX = 3000;

class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.logFile = path.join(dir, 'messages.jsonl');
    this.stateFile = path.join(dir, 'state.json');
    this.byId = new Map();
    this.byRoom = new Map();
    this.gone = new Map(); // id -> { room, ts }
    this.deletions = new Map(); // `${id} ${author}` -> true, from messages of kind "delete"
    this.state = { name: '', people: {}, groups: {}, files: {}, settings: {}, leaves: {}, removed: {}, removedBy: {}, since: Date.now() };
    if (fs.existsSync(this.stateFile)) {
      try {
        Object.assign(this.state, JSON.parse(fs.readFileSync(this.stateFile, 'utf8')));
      } catch {
        fs.renameSync(this.stateFile, `${this.stateFile}.damaged-${Date.now()}`);
      }
    }
    if (fs.existsSync(this.logFile)) {
      for (const line of fs.readFileSync(this.logFile, 'utf8').split('\n')) {
        if (!line) continue;
        let x;
        try { x = JSON.parse(line); } catch { continue; } // a line cut short by a power loss
        if (x.m) this._index(x.m, x.at, !!x.u).seen = !!x.v;
        else if (x.d) {
          const row = this.byId.get(x.d);
          // 1.1.0 did not write who, as only a direct message had this: the other of the two.
          const who = x.p || row?.m.room.split('-').slice(1).find((id) => id !== row.m.from);
          if (row && who) (x.s ? row.read : row.got).add(who);
        } else if (x.r) this._read(x.r, !x.q);
        else if (x.g && x.ts > Date.now() - SYNC_WINDOW * 1.5) this.gone.set(x.g, { room: x.room, ts: x.ts });
      }
      // Starting afresh drops what was deleted and any half-written last line.
      this._rewrite();
    }
  }

  _index(m, at, unread) {
    if (this.byId.has(m.id)) return this.byId.get(m.id);
    // got and read: who has received and who has read a message written here. seen: read here.
    const row = { m, at, unread, seen: false, got: new Set(), read: new Set() };
    this.byId.set(m.id, row);
    if (m.kind === 'delete') this.deletions.set(`${m.text} ${m.from}`, true);
    if (!this.byRoom.has(m.room)) this.byRoom.set(m.room, []);
    const list = this.byRoom.get(m.room);
    let i = list.length;
    while (i > 0 && list[i - 1].at > at) i--;
    list.splice(i, 0, row);
    return row;
  }

  _line(o) { fs.appendFileSync(this.logFile, `${JSON.stringify(o)}\n`, { mode: 0o600 }); }

  _rewrite() {
    const lines = [];
    for (const [room, list] of this.byRoom) {
      for (const row of list) {
        if (this.hidden(row)) continue;
        lines.push(JSON.stringify({ m: row.m, at: row.at, u: row.unread ? 1 : undefined, v: row.seen ? 1 : undefined }));
        for (const p of row.got) lines.push(JSON.stringify({ d: row.m.id, p }));
        for (const p of row.read) lines.push(JSON.stringify({ d: row.m.id, p, s: 1 }));
      }
      if (!list.length) this.byRoom.delete(room);
    }
    for (const [g, { room, ts }] of this.gone) lines.push(JSON.stringify({ g, room, ts }));
    const tmp = `${this.logFile}.tmp`;
    fs.writeFileSync(tmp, lines.map((l) => `${l}\n`).join(''), { mode: 0o600 });
    fs.renameSync(tmp, this.logFile);
  }

  has(id) { return this.byId.has(id) || this.gone.has(id); }

  add(m, at, unread = false) {
    if (this.has(m.id)) return null;
    this._line({ m, at, u: unread ? 1 : undefined });
    return this._index(m, at, unread);
  }

  // Deleted by the person who wrote it.
  hidden(row) { return this.deletions.has(`${row.m.id} ${row.m.from}`); }
  shown(room) { return (this.byRoom.get(room) || []).filter((r) => r.m.kind !== 'delete' && !this.hidden(r)); }

  // Takes a conversation off this device only.
  forget(room) {
    for (const row of this.byRoom.get(room) || []) {
      this.byId.delete(row.m.id);
      this.gone.set(row.m.id, { room, ts: row.m.ts });
    }
    this.byRoom.delete(room);
    this._rewrite();
  }

  // Notes that a person has received, or read, these messages. Returns the rows this changed.
  receipts(rows, p, read) {
    const lines = [];
    const changed = rows.filter((row) => {
      if (read ? row.read.has(p) : row.got.has(p)) return false;
      for (const s of read ? [0, 1] : [0]) {
        const set = s ? row.read : row.got;
        if (set.has(p)) continue;
        set.add(p);
        lines.push(`${JSON.stringify({ d: row.m.id, p, s: s || undefined })}\n`);
      }
      return true;
    });
    if (lines.length) fs.appendFileSync(this.logFile, lines.join(''), { mode: 0o600 });
    return changed;
  }

  recent(room) {
    const since = Date.now() - SYNC_WINDOW;
    return (this.byRoom.get(room) || []).slice(-SYNC_MAX).filter((r) => r.m.ts >= since);
  }

  // Everything another device need not send for this room.
  known(room) {
    return [...this.recent(room).map((r) => r.m.id), ...[...this.gone].filter(([, g]) => g.room === room).map(([id]) => id).slice(-SYNC_MAX)];
  }

  page(room, before = null, count = 60) {
    const list = this.shown(room);
    const end = before ? list.findIndex((r) => r.m.id === before) : list.length;
    return end < 0 ? [] : list.slice(Math.max(0, end - count), end);
  }

  unread(room) { return this.shown(room).filter((r) => r.unread).length; }

  _read(room, seen) {
    const rows = (this.byRoom.get(room) || []).filter((r) => r.unread);
    for (const r of rows) { r.unread = false; r.seen = seen; }
    return rows;
  }

  // Returns what was unread. Without seen the count goes, but nobody is told it was read.
  markRead(room, seen = true) {
    const rows = this._read(room, seen);
    if (rows.length) this._line({ r: room, q: seen ? undefined : 1 });
    return rows;
  }

  save() {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      try {
        this.flush();
        this.failing = false;
      } catch (e) {
        // A full disk, most likely. Try again later, and say so once.
        if (!this.failing) this.onproblem?.(`${name} could not save to this device's disk: ${e.code === 'ENOSPC' ? 'it is full' : e.message}.`);
        this.failing = true;
        this.timer = setTimeout(() => { this.timer = null; this.save(); }, 15000);
      }
    }, 300);
  }

  close() {
    try { this.flush(); } catch (e) { console.error('not saved', e.message); }
    clearTimeout(this.timer);
    this.closed = true;
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.closed) return;
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }
}

module.exports = { Store };
