// Music. One person in a room plays what their computer plays, from whatever app, and whoever
// presses Listen hears it. It goes straight from that person to each listener, apart from calls.
// Its signals travel as those of calls do, under a name that versions without music ignore.
const LISTENERS = 40; // at once, as each is sent a stream of their own
const MUSIC_BITS = 160000; // a second for each listener, in stereo
const ASK_AGAIN_MS = 8000;
const QUIET_MS = 5000; // silence after which the one who plays is told that there is no sound

const Music = {
  present: new Map(), // room -> Map(person id -> { session, count, at })
  host: null, // while this computer plays: { room, session, stream, track, clean, held, quiet, ice, peers }
  heard: null, // what is listened to here: { room, from, host, session, pc, ice, audio, state, asked }
  onchange: () => {},
  onnote: () => {},
  near: () => false,
  inCall: () => false,
  nameOf: () => 'Someone',

  init(myId) {
    this.me = myId;
    setInterval(() => this.tick(), ANNOUNCE_MS);
    setInterval(() => this.level(), 1000);
  },

  // Who plays in a room, other than this device.
  playing(room) { return this.present.get(room)?.keys().next().value; },
  count(room) { return this.host?.room === room ? this.host.peers.size : this.present.get(room)?.get(this.playing(room))?.count || 0; },
  say(to, room, what) { return lan.signal(to, { room, k: 'music', ...what }).catch(() => {}); },

  // ---- playing -----------------------------------------------------------------------

  async start(room) {
    if (this.busy || this.host) return;
    if (this.playing(room)) return this.onnote(`${this.nameOf(this.playing(room))} is already playing here.`);
    this.busy = true;
    let stream;
    try {
      // The system gives sound only together with a picture, which is let go of at once.
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, restrictOwnAudio: true } });
      for (const t of stream.getVideoTracks()) { t.stop(); stream.removeTrack(t); }
      const [track] = stream.getAudioTracks();
      if (!track) throw new Error('no sound');
      const ice = await lan.ice().catch(() => null);
      this.stopListening();
      track.contentHint = 'music';
      // clean: this app's own sound is left out. Where the system cannot do that, a call would be
      // played to everyone who listens, so the music is held while there is one.
      const h = this.host = { room, session: crypto.randomUUID(), stream, track, clean: track.getSettings().restrictOwnAudio === true, held: false, quiet: false, sound: Date.now(), ice, peers: new Map() };
      track.onended = () => { if (this.host === h) { this.stop(); this.onnote('The music stopped: this computer no longer gives its sound.'); } };
      h.ctx = new AudioContext();
      h.meter = h.ctx.createAnalyser();
      h.ctx.createMediaStreamSource(stream).connect(h.meter);
      this.hold();
      this.announce();
    } catch (e) {
      console.warn('music', e.name, e.message);
      stream?.getTracks().forEach((t) => t.stop());
      this.onnote('This computer does not let the app have its sound, so it cannot be played to others.');
    } finally {
      this.busy = false;
    }
    this.onchange();
  },

  stop() {
    const h = this.host;
    if (!h) return;
    this.host = null;
    this.say(null, h.room, { do: 'off' });
    for (const p of h.peers.values()) this.drop(p);
    h.stream.getTracks().forEach((t) => t.stop());
    h.ctx.close();
    this.onchange();
  },

  // To be told whenever a call begins or ends here.
  hold() {
    const h = this.host;
    if (!h) return;
    h.held = !h.clean && this.inCall();
    h.track.enabled = !h.held;
    if (h.held) Object.assign(h, { quiet: false, sound: Date.now() });
  },

  level() {
    const h = this.host;
    if (!h || h.held) return;
    const buf = new Float32Array(h.meter.fftSize);
    h.meter.getFloatTimeDomainData(buf);
    if (buf.some((v) => Math.abs(v) > 0.0005)) h.sound = Date.now();
    const quiet = Date.now() - h.sound > QUIET_MS;
    if (quiet !== h.quiet) { h.quiet = quiet; this.onchange(); }
  },

  announce(to = null) { if (this.host) this.say(to, this.host.room, { do: 'on', session: this.host.session, count: this.host.peers.size }); },

  async send(id, session) {
    const h = this.host;
    if (!h.peers.has(id) && h.peers.size >= LISTENERS) return this.say(id, h.room, { do: 'full', to: session });
    this.drop(h.peers.get(id));
    const pc = this.connection(id, h.ice);
    const p = { pc, session, ice: [] };
    h.peers.set(id, p);
    pc.onicecandidate = (e) => { if (e.candidate) this.say(id, h.room, { do: 'ice', to: session, candidate: e.candidate.toJSON() }); };
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.without(id); };
    pc.addTransceiver(h.track, { direction: 'sendonly', streams: [h.stream], sendEncodings: [{ maxBitrate: MUSIC_BITS }] });
    await pc.setLocalDescription();
    if (p.closed) return;
    this.say(id, h.room, { do: 'offer', session: h.session, to: session, sdp: pc.localDescription.sdp });
    this.announce();
    this.onchange();
  },

  without(id) {
    const p = this.host?.peers.get(id);
    if (!p) return;
    this.drop(p);
    this.host.peers.delete(id);
    this.announce();
    this.onchange();
  },

  // ---- listening ---------------------------------------------------------------------

  listen(room) {
    const from = this.playing(room);
    if (!from || this.host) return;
    this.stopListening();
    this.heard = { room, from, host: this.present.get(room).get(from).session, audio: new Audio(), state: 'connecting' };
    this.setVolume();
    if (localStorage.speaker) this.setSpeaker(localStorage.speaker);
    this.ask();
    this.onchange();
  },

  // Each try has a session of its own, so that nothing from an earlier one is taken for it.
  ask() {
    const l = this.heard;
    this.drop(l);
    Object.assign(l, { session: crypto.randomUUID(), pc: null, closed: false, ice: [], state: 'connecting', asked: Date.now() });
    this.say(l.from, l.room, { do: 'join', to: l.host, session: l.session });
  },

  stopListening() {
    const l = this.heard;
    if (!l) return;
    this.heard = null;
    this.say(l.from, l.room, { do: 'leave', to: l.host, session: l.session });
    this.drop(l);
    l.audio.srcObject = null;
    this.onchange();
  },

  async receive(l, sdp) {
    const { session } = l;
    const ice = await lan.ice().catch(() => null);
    if (this.heard !== l || l.session !== session) return;
    const pc = l.pc = this.connection(l.from, ice);
    pc.onicecandidate = (e) => { if (e.candidate) this.say(l.from, l.room, { do: 'ice', to: l.host, session, candidate: e.candidate.toJSON() }); };
    pc.ontrack = (e) => {
      e.receiver.jitterBufferTarget = 150; // a little later, but without gaps on Wi-Fi
      l.audio.srcObject = new MediaStream([e.track]);
      l.audio.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (l.pc !== pc) return;
      l.state = pc.connectionState;
      if (l.state === 'failed') l.asked = 0; // the next tick asks again
      this.onchange();
    };
    await pc.setRemoteDescription({ type: 'offer', sdp });
    // Without being asked for both channels, the other side sends one.
    const answer = await pc.createAnswer();
    const opus = /a=rtpmap:(\d+) opus\/48000/i.exec(answer.sdp)?.[1];
    answer.sdp = answer.sdp.replace(new RegExp(`(a=fmtp:${opus} [^\\r\\n]*)`), `$1;stereo=1;maxaveragebitrate=${MUSIC_BITS}`);
    await pc.setLocalDescription(answer);
    if (l.pc !== pc) return;
    this.say(l.from, l.room, { do: 'answer', to: l.host, session, sdp: pc.localDescription.sdp });
    await this.flushIce(l);
  },

  setVolume(v) {
    if (v !== undefined) localStorage.musicVolume = v;
    if (this.heard) this.heard.audio.volume = Number(localStorage.musicVolume ?? 0.7);
  },
  setSpeaker(id) { this.heard?.audio.setSinkId?.(id).catch(() => {}); },

  // ---- both --------------------------------------------------------------------------

  connection(id, ice) { return new RTCPeerConnection(this.near(id) ? { iceServers: [] } : ice || { iceServers: [], iceTransportPolicy: 'relay' }); },

  drop(p) {
    if (!p) return;
    p.closed = true;
    if (!p.pc) return;
    p.pc.onconnectionstatechange = null;
    p.pc.close();
  },

  async addIce(p, candidate) {
    if (p.pc?.remoteDescription) await p.pc.addIceCandidate(candidate).catch(() => {});
    else p.ice.push(candidate);
  },
  async flushIce(p) { for (const c of p.ice.splice(0)) await p.pc.addIceCandidate(c).catch(() => {}); },

  async signal(from, d) {
    const { room } = d;
    if (d.do === 'off') return this.gone(room, from, true);
    if (d.do === 'on') {
      if (typeof d.session !== 'string') return;
      if (!this.present.has(room)) this.present.set(room, new Map());
      const old = this.present.get(room).get(from);
      const count = Number.isInteger(d.count) ? d.count : 0;
      this.present.get(room).set(from, { session: d.session, count, at: Date.now() });
      // Two who start in the same moment: both keep the one with the smaller id.
      if (this.host?.room === room && from < this.me) { this.stop(); this.onnote(`${this.nameOf(from)} is already playing here.`); }
      const l = this.heard;
      if (l?.room === room && l.from === from && l.host !== d.session) { l.host = d.session; this.ask(); }
      if (!old || old.session !== d.session || old.count !== count) this.onchange();
      return;
    }
    const h = this.host;
    if (h && h.room === room && d.to === h.session) {
      if (d.do === 'join' && typeof d.session === 'string') return this.send(from, d.session);
      const p = h.peers.get(from);
      if (!p || p.session !== d.session) return;
      if (d.do === 'leave') return this.without(from);
      if (d.do === 'ice') return this.addIce(p, d.candidate);
      if (d.do === 'answer' && p.pc.signalingState === 'have-local-offer') {
        await p.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
        await this.flushIce(p);
      }
      return;
    }
    const l = this.heard;
    if (!l || l.room !== room || l.from !== from || d.to !== l.session) return;
    if (d.do === 'ice') return this.addIce(l, d.candidate);
    if (d.do === 'full') { this.stopListening(); return this.onnote(`${LISTENERS} people are already listening, which is the most there can be.`); }
    if (d.do === 'offer' && !l.pc) return this.receive(l, d.sdp);
  },

  tick() {
    const now = Date.now();
    for (const [room, people] of this.present) for (const [id, p] of people) if (now - p.at > (this.hears(room, id) ? HEARD_MS : GONE_MS)) this.gone(room, id);
    this.announce();
    const l = this.heard;
    if (l && l.state !== 'connected' && now - l.asked > ASK_AGAIN_MS) this.ask();
  },

  gone(room, id, told = false) {
    const people = this.present.get(room);
    if (!people?.delete(id)) return;
    if (!people.size) this.present.delete(room);
    if (this.heard?.room === room && this.heard.from === id) {
      this.stopListening();
      this.onnote(told ? `${this.nameOf(id)} stopped the music.` : `The music stopped: ${this.nameOf(id)} is no longer connected.`);
    }
    this.onchange();
  },

  hears(room, id) { return this.heard?.room === room && this.heard.from === id && this.heard.state === 'connected'; },
  online(id) { this.announce(id); },
  // As with calls, a short break in the message link does not stop what still flows.
  offline(id) {
    for (const room of [...this.present.keys()]) if (!this.hears(room, id)) this.gone(room, id);
    if (this.host?.peers.has(id) && this.host.peers.get(id).pc.connectionState !== 'connected') this.without(id);
  },

  // Asks may(room, person) whether each may still be in the room: they may have left the group,
  // or it was deleted, or one of the two removed the other.
  check(may) {
    if (this.host && !may(this.host.room, this.me)) this.stop();
    for (const id of [...(this.host?.peers.keys() || [])]) if (!may(this.host.room, id)) this.without(id);
    if (this.heard && !(may(this.heard.room, this.me) && may(this.heard.room, this.heard.from))) this.stopListening();
    for (const [room, people] of this.present) {
      for (const id of people.keys()) if (!may(room, this.me) || !may(room, id)) people.delete(id);
      if (!people.size) this.present.delete(room);
    }
  },
};
