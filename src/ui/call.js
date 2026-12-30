// Voice and video calls. Each room has at most one call; everyone in it is connected straight to
// everyone else. Being in a call is announced every few seconds, so nobody has to host it.
const CALL_LIMIT = 16;
const ANNOUNCE_MS = 4000;
const GONE_MS = 13000;
const HEARD_MS = 60000; // how long sound alone keeps a call up when messages have stopped getting through
const RING_MS = 35000;
const CAMERAS = 8; // at once in one call: every device sends its picture to, and shows, all the others
const UPLOAD = 3e6; // bits a second for one's own picture, shared among those it is sent to

const Calls = {
  present: new Map(), // room -> Map(person id -> { session, muted, cam, at })
  mine: null, // { room, session, stream, muted, peers, cam: the camera's track, facing, ice }
  ringing: null, // { room, from }
  onchange: () => {},
  onring: () => {},
  onnote: () => {},
  near: () => false, // whether someone is reached over the local network rather than Tailscale

  init(myId) {
    this.me = myId;
    setInterval(() => this.tick(), ANNOUNCE_MS);
    setInterval(() => this.levels(), 250);
  },

  inRoom(room) { return [...(this.present.get(room)?.keys() || [])]; },
  ringsFor(room) { return room !== 'everyone'; },

  async join(room, video = false) {
    if (this.busy) return;
    if (this.mine?.room === room) return video && !this.mine.cam ? this.camera(true) : undefined;
    if (this.inRoom(room).length >= CALL_LIMIT) return this.onnote(`This call is full (${CALL_LIMIT} people).`);
    this.busy = true;
    try {
      if (this.mine) this.leave();
      this.stopRing();
      let stream = null;
      const ice = await lan.ice();
      if (!ice && !this.near()) return this.onnote('There is no connection yet. Try again in a moment.');
      await lan.microphone();
      await lan.inCall(true);
      const deviceId = localStorage.mic ? { ideal: localStorage.mic } : undefined;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      } catch (e) {
        this.onnote(e.name === 'NotAllowedError' ? 'This app may not use the microphone, so you can only listen. Allow it in your system settings.' : 'No working microphone was found, so you can only listen.');
      }
      const starting = this.inRoom(room).length === 0;
      this.mine = { room, session: crypto.randomUUID(), stream, muted: !stream, peers: new Map(), starting, joinedAt: Date.now(), met: false, cam: null, facing: 'user', ice, video };
      if (stream) this.meter(stream);
      if (video) await this.camera(true, false);
      if (!this.mine) return; // the room went while the camera was starting
      if (starting) lan.logCall(room, video).catch(() => {});
      this.announce();
      for (const [id, p] of this.present.get(room) || []) this.meet(id, p.session);
    } finally {
      this.busy = false;
    }
    this.onchange();
  },

  meter(stream) {
    const ctx = new AudioContext();
    const node = ctx.createAnalyser();
    node.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(node);
    Object.assign(this.mine, { ctx, meterNode: node });
  },

  // The way for a picture is there from the start of each connection, so turning the camera on
  // and off only changes what goes down it.
  async camera(on, tell = true) {
    const c = this.mine;
    if (!c || c.turning) return;
    if (!on) {
      this.stopCamera(c);
    } else {
      if ([...(this.present.get(c.room)?.values() || [])].filter((p) => p.cam).length >= CAMERAS) return this.onnote(`${CAMERAS} cameras are already on, which is the most a call can have.`);
      c.turning = true;
      try {
        if (!await lan.camera()) throw Object.assign(new Error(), { name: 'NotAllowedError' });
        // A phone cannot open its second camera while the first is on.
        c.cam?.stop();
        const chosen = localStorage.camera && lan.platform !== 'android' ? { deviceId: { ideal: localStorage.camera } } : { facingMode: c.facing };
        const s = await navigator.mediaDevices.getUserMedia({ video: { ...chosen, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } } });
        const [track] = s.getVideoTracks();
        if (this.mine !== c) return track.stop();
        c.cam = track;
        c.picture = s;
        track.onended = () => { if (c.cam === track) { this.stopCamera(c); this.onnote('Your camera stopped.'); this.announce(); this.onchange(); } };
      } catch (e) {
        this.stopCamera(c);
        this.onnote(e.name === 'NotAllowedError' ? 'This app may not use the camera. Allow it in your system settings.' : e.name === 'NotReadableError' ? 'Another app is using the camera.' : 'No working camera was found.');
      } finally {
        c.turning = false;
      }
    }
    if (this.mine !== c) return;
    this.phone();
    for (const p of c.peers.values()) this.show(p);
    this.tune();
    if (tell) this.announce();
    this.onchange();
  },

  // Tells the phone what the call is: with pictures the screen stays on, and the sound comes
  // from the loudspeaker unless there is a headset, as nobody holds it to their ear.
  phone(watching = this.mine?.watching) {
    const c = this.mine;
    if (!c) return;
    c.watching = watching;
    lan.inCall(true, !!c.cam, !!watching).catch(() => {});
    if (lan.platform !== 'android' || c.loud !== undefined || !(c.cam || watching)) return;
    c.loud = false;
    lan.loud(true, true).then((on) => { if (on) { c.loud = true; this.onchange(); } }).catch(() => {});
  },

  stopCamera(c) {
    c.cam?.stop();
    c.cam = c.picture = null;
  },

  flip() {
    if (!this.mine?.cam || this.mine.turning) return;
    this.mine.facing = this.mine.facing === 'user' ? 'environment' : 'user';
    return this.camera(true);
  },

  // Puts one's own picture, or nothing, on the way to one person.
  show(p) {
    const t = p.pc.getTransceivers().find((x) => x.receiver.track.kind === 'video');
    t?.sender.replaceTrack(this.mine?.cam || null).catch(() => {});
  },

  // The more people there are, the smaller the picture each is sent, so a home connection can
  // carry it. The browser goes lower still by itself when it must.
  tune() {
    const c = this.mine;
    if (!c?.cam) return;
    const n = Math.max(1, [...c.peers.values()].filter((p) => p.state === 'connected').length);
    const tall = Math.min(c.cam.getSettings().height || 720, c.cam.getSettings().width || 720);
    for (const p of c.peers.values()) {
      const sender = p.pc.getTransceivers().find((x) => x.receiver.track.kind === 'video')?.sender;
      const how = sender?.getParameters();
      if (!how?.encodings?.length) continue;
      how.encodings[0].maxBitrate = Math.max(150000, Math.min(1.8e6, UPLOAD / n));
      how.encodings[0].scaleResolutionDownBy = Math.max(1, tall / (n <= 1 ? 720 : n <= 3 ? 480 : 270));
      sender.setParameters(how).catch(() => {});
    }
  },

  leave() {
    const c = this.mine;
    if (!c) return;
    this.mine = null;
    lan.signal(null, { room: c.room, k: 'out' }).catch(() => {});
    lan.inCall(false).catch(() => {});
    for (const p of c.peers.values()) this.drop(p);
    c.stream?.getTracks().forEach((t) => t.stop());
    this.stopCamera(c);
    c.ctx?.close();
    this.onchange();
  },

  mute(on) {
    if (!this.mine?.stream) return;
    this.mine.muted = on;
    this.mine.stream.getAudioTracks().forEach((t) => { t.enabled = !on; });
    this.announce();
    this.onchange();
  },

  announce(to = null) {
    const c = this.mine;
    if (!c) return;
    const ring = c.starting && !c.met && this.ringsFor(c.room) && Date.now() - c.joinedAt < RING_MS;
    lan.signal(to, { room: c.room, k: 'in', session: c.session, muted: c.muted, cam: !!c.cam, ring, video: c.video }).catch(() => {});
  },

  tick() {
    const now = Date.now();
    for (const [room, people] of this.present) for (const [id, p] of people) if (now - p.at > (this.hears(room, id) ? HEARD_MS : GONE_MS)) this.gone(room, id);
    if (!this.mine) return;
    this.announce();
    const c = this.mine;
    if (c.starting && !c.met && c.room.startsWith('d-') && now - c.joinedAt > RING_MS) {
      this.leave();
      this.onnote('No answer.');
    }
  },

  gone(room, id) {
    const people = this.present.get(room);
    if (!people?.delete(id)) return;
    if (!people.size) this.present.delete(room);
    if (this.mine?.room === room) {
      this.drop(this.mine.peers.get(id));
      this.mine.peers.delete(id);
      this.tune();
      // A call between two people ends when one of them hangs up.
      if (room.startsWith('d-')) { this.leave(); this.onnote('The call ended.'); }
    }
    if (this.ringing?.room === room && !people.size) this.stopRing();
    this.onchange();
  },

  hears(room, id) { return this.mine?.room === room && this.mine.peers.get(id)?.pc.connectionState === 'connected'; },
  // A short break in the message link must not hang up a call whose sound still flows.
  offline(id) { for (const room of [...this.present.keys()]) if (!this.hears(room, id)) this.gone(room, id); },
  // The room itself is gone: the group was deleted, or this person is no longer in it.
  closed(room) {
    if (this.mine?.room === room) this.leave();
    if (this.ringing?.room === room) this.stopRing();
    this.present.delete(room);
  },
  async online(id) {
    const c = this.mine;
    if (!c) return;
    c.ice ||= await lan.ice().catch(() => null); // the call may have begun before there was a relay
    if (this.mine === c) this.announce(id);
  },

  async signal(from, d) {
    if (d.k === 'out') return this.gone(d.room, from);
    if (d.k === 'no') {
      if (this.mine?.room === d.room && d.room.startsWith('d-') && !this.mine.met) { this.leave(); this.onnote('They declined the call.'); }
      return;
    }
    const c = this.mine?.room === d.room ? this.mine : null;
    if (d.k === 'in') {
      if (typeof d.session !== 'string') return;
      if (!this.present.has(d.room)) this.present.set(d.room, new Map());
      const people = this.present.get(d.room);
      const old = people.get(from);
      people.set(from, { session: d.session, muted: !!d.muted, cam: d.cam, at: Date.now() });
      if (c) {
        c.met = true;
        if (old?.session !== d.session) this.announce(from);
        this.meet(from, d.session);
      } else if (d.ring && old?.session !== d.session) {
        this.ring(d.room, from, d.video === true);
      }
      if (!old || old.session !== d.session || old.muted !== !!d.muted || old.cam !== d.cam) this.onchange();
      return;
    }
    if (!c || d.to !== c.session) return;
    if (d.k === 'offer') {
      const p = this.connect(from, d.session, d.offer);
      await p.pc.setRemoteDescription({ type: 'offer', sdp: d.sdp });
      for (const t of p.pc.getTransceivers()) if (t.receiver.track.kind === 'video') t.direction = 'sendrecv';
      this.show(p);
      await p.pc.setLocalDescription();
      lan.signal(from, { room: d.room, k: 'answer', to: d.session, offer: d.offer, sdp: p.pc.localDescription.sdp });
      await this.flushIce(p);
      return;
    }
    const p = c.peers.get(from);
    if (d.k === 'ice' && (!p || p.offer !== d.offer)) return;
    if (d.k === 'answer' && p?.offer === d.offer && p.pc.signalingState === 'have-local-offer') {
      await p.pc.setRemoteDescription({ type: 'answer', sdp: d.sdp });
      this.tune();
      await this.flushIce(p);
    } else if (d.k === 'ice') {
      if (p.pc.remoteDescription) await p.pc.addIceCandidate(d.candidate).catch(() => {});
      else p.ice.push(d.candidate);
    }
  },

  async flushIce(p) {
    for (const candidate of p.ice.splice(0)) await p.pc.addIceCandidate(candidate).catch(() => {});
  },

  // Of any two people, the one with the smaller id makes the offer.
  async meet(id, session) {
    const have = this.mine.peers.get(id);
    if (have?.session === session) return;
    if (this.me > id) return;
    const { room } = this.mine;
    const p = this.connect(id, session, crypto.randomUUID());
    if (!p.pc.getTransceivers().length) p.pc.addTransceiver('audio', { direction: 'recvonly' });
    // Not to a version from before there was video: it would take the picture for the sound.
    if (this.present.get(room)?.get(id)?.cam !== undefined) p.pc.addTransceiver('video', { direction: 'sendrecv' });
    this.show(p);
    await p.pc.setLocalDescription();
    if (p.closed) return;
    lan.signal(id, { room, k: 'offer', session: this.mine.session, to: session, offer: p.offer, sdp: p.pc.localDescription.sdp });
  },

  connect(id, session, offer) {
    const c = this.mine;
    this.drop(c.peers.get(id));
    // No outside STUN or TURN server: only this network's own addresses are ever tried.
    const pc = new RTCPeerConnection(this.near(id) ? { iceServers: [] } : c.ice || { iceServers: [], iceTransportPolicy: 'relay' });
    const p = { pc, session, offer, ice: [], audio: new Audio(), picture: null, state: 'connecting' };
    c.peers.set(id, p);
    c.stream?.getTracks().forEach((t) => pc.addTrack(t, c.stream));
    pc.onicecandidate = (e) => {
      if (e.candidate) lan.signal(id, { room: c.room, k: 'ice', to: session, offer, candidate: e.candidate.toJSON() });
    };
    pc.ontrack = (e) => {
      if (e.track.kind === 'video') { p.picture = new MediaStream([e.track]); return this.onchange(); }
      p.audio.srcObject = new MediaStream([e.track]);
      if (localStorage.speaker && p.audio.setSinkId) p.audio.setSinkId(localStorage.speaker).catch(() => {});
      p.audio.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      p.state = pc.connectionState;
      if (p.state === 'failed') {
        setTimeout(async () => {
          c.ice = await lan.ice().catch(() => null) || c.ice; // the relay may have been started anew
          if (this.mine !== c || c.peers.get(id) !== p) return;
          this.drop(p);
          c.peers.delete(id);
          this.meet(id, session);
        }, 1500);
      }
      this.tune();
      this.onchange();
    };
    return p;
  },

  drop(p) {
    if (!p) return;
    p.closed = true;
    p.pc.onconnectionstatechange = null;
    p.pc.close();
    p.audio.srcObject = null;
  },

  levels() {
    const c = this.mine;
    if (!c) return;
    const speaking = new Set();
    if (c.meterNode && !c.muted) {
      const buf = new Float32Array(512);
      c.meterNode.getFloatTimeDomainData(buf);
      if (Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / 512) > 0.02) speaking.add(this.me);
    }
    for (const [id, p] of c.peers) {
      const level = p.pc.getReceivers().find((r) => r.track.kind === 'audio')?.getSynchronizationSources()[0]?.audioLevel || 0;
      if (level > 0.02) speaking.add(id);
    }
    document.querySelectorAll('#callBar .chip, #stage figure').forEach((el) => el.classList.toggle('speaking', speaking.has(el.dataset.id)));
  },

  setSpeaker(id) { for (const p of this.mine?.peers.values() || []) p.audio.setSinkId(id).catch(() => {}); },

  ring(room, from, video) {
    if (this.ringing) return;
    const ctx = new AudioContext();
    const beep = () => {
      for (const [at, hz] of [[0, 520], [0.22, 660]]) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = hz;
        g.gain.setValueAtTime(0.12, ctx.currentTime + at);
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + at + 0.2);
        o.connect(g).connect(ctx.destination);
        o.start(ctx.currentTime + at);
        o.stop(ctx.currentTime + at + 0.2);
      }
    };
    beep();
    this.ringing = { room, from, video, ctx, beeps: setInterval(beep, 1800), end: setTimeout(() => this.stopRing(), RING_MS) };
    this.onring(this.ringing);
  },

  stopRing() {
    if (!this.ringing) return;
    clearInterval(this.ringing.beeps);
    clearTimeout(this.ringing.end);
    this.ringing.ctx.close();
    this.ringing = null;
    this.onring(null);
  },

  decline() {
    const r = this.ringing;
    this.stopRing();
    if (r) lan.signal(r.from, { room: r.room, k: 'no' });
  },
};
