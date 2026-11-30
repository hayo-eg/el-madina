// Multiplayer transport: MQTT over WebSocket to free public brokers.
// No accounts, no keys, no backend of our own. A "room" is just a topic prefix.
// Everyone who knows the room code lands in the same city.

const TD = new TextDecoder();
const TE = new TextEncoder();

const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://mqtt.eclipseprojects.io/mqtt',
  'wss://test.mosquitto.org:8081/mqtt'
];

function encRL(n) { const o = []; do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 0x80; o.push(d); } while (n > 0); return o; }
function strBytes(s) { const b = TE.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
function pkt(h, body) { return new Uint8Array([h, ...encRL(body.length), ...body]); }

class MqttSocket {
  constructor(url, clientId) {
    this.url = url; this.clientId = clientId;
    this.ws = null; this.buf = new Uint8Array(0);
    this.onMessage = () => {}; this.onClose = () => {};
    this.ready = false; this.closed = false;
  }
  open() {
    return new Promise((res, rej) => {
      let settled = false;
      const fail = e => { if (settled) return; settled = true; try { this.ws && this.ws.close(); } catch (_) {} rej(e || new Error('ws')); };
      try { this.ws = new WebSocket(this.url, ['mqtt']); } catch (e) { return fail(e); }
      this.ws.binaryType = 'arraybuffer';
      const to = setTimeout(() => fail(new Error('timeout')), 6500);
      this.ws.addEventListener('open', () => { try { this.ws.send(pkt(0x10, [0, 4, 77, 81, 84, 84, 4, 0x02, 0, 45, ...strBytes(this.clientId)])); } catch (e) { fail(e); } });
      this.ws.addEventListener('message', e => this.feed(new Uint8Array(e.data), rc => {
        if (settled) return;
        clearTimeout(to);
        if (rc === 0) { settled = true; this.ready = true; res(); } else fail(new Error('connack ' + rc));
      }));
      this.ws.addEventListener('close', () => { clearTimeout(to); const wasReady = this.ready; this.ready = false; fail(new Error('closed')); if (wasReady && !this.closed) this.onClose(); });
      this.ws.addEventListener('error', () => {});
    });
  }
  feed(chunk, connack) {
    const b = new Uint8Array(this.buf.length + chunk.length);
    b.set(this.buf); b.set(chunk, this.buf.length); this.buf = b;
    for (;;) {
      if (this.buf.length < 2) return;
      let i = 1, mult = 1, rem = 0, x;
      do { if (i >= this.buf.length) return; x = this.buf[i++]; rem += (x & 127) * mult; mult *= 128; } while (x & 128);
      if (this.buf.length < i + rem) return;
      const body = this.buf.subarray(i, i + rem), type = this.buf[0] >> 4;
      this.buf = this.buf.slice(i + rem);
      if (type === 2) connack(body[1]);
      else if (type === 3) {
        const tl = (body[0] << 8) | body[1];
        if (body.length >= 2 + tl) this.onMessage(TD.decode(body.subarray(2, 2 + tl)), TD.decode(body.subarray(2 + tl)));
      }
    }
  }
  sub(topic) { if (this.ready) this.ws.send(pkt(0x82, [0, 1, ...strBytes(topic), 0])); }
  pub(topic, text) { if (this.ready) this.ws.send(pkt(0x30, [...strBytes(topic), ...TE.encode(text)])); }
  ping() { if (this.ready) this.ws.send(new Uint8Array([0xC0, 0])); }
  close() { this.closed = true; this.ready = false; try { this.ws && this.ws.close(); } catch (_) {} }
}

export function cleanName(s) {
  return String(s || '').replace(/[<>&"'`\\\u0000-\u001f]/g, '').trim().slice(0, 14) || 'لاعب';
}
export function cleanRoom(s) {
  const r = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return r || 'HARA';
}
function cleanText(s) { return String(s || '').replace(/[<>&"'`\\\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120); }

export class Net {
  constructor() {
    this.id = 'p' + Math.random().toString(36).slice(2, 8);
    this.room = ''; this.name = '';
    this.peers = new Map();
    this.status = 'off';
    this.onStatus = () => {}; this.onChat = () => {}; this.onPeer = () => {}; this.onLeave = () => {}; this.onPeers = () => {};
    this.sock = null; this.want = false; this.tries = 0; this.bi = 0; this.rt = 0;
    this.lastSend = 0; this.lastTick = 0; this.lastPing = 0; this.seq = 0; this.chatCool = 0;
  }
  get online() { return this.status === 'on' && !!this.sock; }
  setStatus(s) { if (this.status === s) return; this.status = s; this.onStatus(s); }

  connect(room, name) {
    this.room = cleanRoom(room); this.name = cleanName(name);
    this.want = true; this.tries = 0; this.peers.clear(); this.onPeers();
    try { this.bi = +(localStorage.getItem('madina_net_broker') || 0) || 0; } catch (e) { this.bi = 0; }
    this.open();
  }
  async open() {
    if (!this.want || this.sock) return;
    this.setStatus(this.tries ? 'retry' : 'connecting');
    const sock = new MqttSocket(BROKERS[this.bi % BROKERS.length], this.id + Math.random().toString(36).slice(2, 5));
    sock.onMessage = (t, m) => { if (t === 'duplex/hara/' + this.room + '/g') this.msg(m); };
    sock.onClose = () => { if (this.sock === sock) { this.sock = null; this.setStatus('retry'); this.retry(); } };
    try {
      await sock.open();
      if (!this.want) { sock.close(); return; }
      this.sock = sock; this.tries = 0;
      try { localStorage.setItem('madina_net_broker', String(this.bi % BROKERS.length)); } catch (e) {}
      sock.sub('duplex/hara/' + this.room + '/g');
      this.setStatus('on');
      this.send({ t: 'j', i: this.id, n: this.name });
    } catch (e) {
      this.bi++;
      this.retry();
    }
  }
  retry() {
    if (!this.want) return;
    this.tries++;
    clearTimeout(this.rt);
    const d = Math.min(7000, 800 * this.tries);
    this.rt = setTimeout(() => { if (this.want && !this.sock) this.open(); }, d);
  }
  disconnect() {
    this.want = false; clearTimeout(this.rt);
    if (this.sock) { this.send({ t: 'l', i: this.id }); this.sock.close(); this.sock = null; }
    this.peers.clear(); this.onPeers(); this.setStatus('off');
  }
  send(obj) { if (this.sock) this.sock.pub('duplex/hara/' + this.room + '/g', JSON.stringify(obj)); }

  msg(raw) {
    if (!raw || raw.length > 1200) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object' || typeof m.i !== 'string' || m.i === this.id) return;
    const id = m.i.slice(0, 12), now = performance.now();
    if (m.t === 'l') { if (this.peers.delete(id)) { this.onLeave(id); this.onPeers(); } return; }
    const nm = (typeof m.n === 'string' && m.n) ? cleanName(m.n) : null;
    let p = this.peers.get(id);
    if (!p) {
      p = { id, name: nm || 'لاعب', x: 0, z: 0, h: 0, m: 0, s: 0, last: now, born: now };
      this.peers.set(id, p);
      if (m.t === 'c') return; // chat from someone we never saw move: wait for a state packet
      this.onPeer(p); this.onPeers();
    }
    p.last = now;
    if (nm) p.name = nm;
    if (m.t === 's') {
      if (typeof m.x === 'number' && isFinite(m.x) && typeof m.z === 'number' && isFinite(m.z)) {
        p.x = Math.max(-400, Math.min(400, m.x)); p.z = Math.max(-400, Math.min(400, m.z));
      }
      if (typeof m.h === 'number' && isFinite(m.h)) p.h = m.h;
      p.m = m.m ? 1 : 0;
      p.s = typeof m.s === 'number' && isFinite(m.s) ? Math.max(-400, Math.min(400, m.s)) : 0;
      this.onPeers();
    } else if (m.t === 'c') {
      const text = cleanText(m.c);
      if (text) this.onChat({ id, name: p.name, text, own: false });
    } else if (m.t === 'j') {
      this.onPeer(p); this.lastSend = 0; this.onPeers();
    }
  }

  state(x, z, h, m, s) {
    const now = performance.now();
    if (!this.sock || now - this.lastSend < 145) return;
    this.lastSend = now; this.seq++;
    const msg = { t: 's', i: this.id, n: this.name, x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10, h: Math.round(h * 100) / 100, m: m ? 1 : 0, s: Math.round(s || 0) };
    this.send(msg);
  }
  chat(text) {
    const t = cleanText(text);
    if (!t || !this.sock) return null;
    const now = performance.now();
    if (now - this.chatCool < 600) return null;
    this.chatCool = now;
    this.send({ t: 'c', i: this.id, n: this.name, c: t });
    return t;
  }
  update() {
    const now = performance.now();
    if (this.sock && now - this.lastPing > 25000) { this.lastPing = now; this.sock.ping(); }
    if (now - this.lastTick > 1000) {
      this.lastTick = now;
      let gone = false;
      for (const [k, p] of this.peers) if (now - p.last > 9000) { this.peers.delete(k); this.onLeave(k); gone = true; }
      if (gone) this.onPeers();
    }
  }
  list() { return [...this.peers.values()].sort((a, b) => a.born - b.born); }
}
