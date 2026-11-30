// Online play: other players' characters, name tags, chat and the friends panel.
// The city itself is local on every phone (same map, same streets). What travels is
// each player's position, whether they are walking or driving, their name and chat.
import * as THREE from 'three';
import { Net, cleanName, cleanRoom } from './net.js';
import { makePerson, animateWalk } from './npc.js';
import { makeCar } from './vehicles.js';
import { Models } from './models.js';

const $ = id => document.getElementById(id);
const KEY = 'madina_net_v1';
const CAR_COLORS = ['#3b82f6', '#e74c3c', '#2ecc71', '#f1c40f', '#9b59b6', '#1abc9c', '#e67e22', '#fd79a8'];
const CAR_TYPES = ['sedan', 'suv', 'sports', 'hatch', 'taxi', 'pickup'];
const tags = {};

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h); }

function nameTex(name) {
  if (tags[name]) return tags[name];
  const c = document.createElement('canvas'); c.width = 256; c.height = 72;
  const g = c.getContext('2d');
  g.font = 'bold 30px Tahoma, Arial, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.direction = 'rtl';
  const w = Math.max(70, Math.min(244, g.measureText(name).width + 30));
  g.fillStyle = 'rgba(10,16,28,.8)';
  g.beginPath(); (g.roundRect || g.rect).call(g, 128 - w / 2, 12, w, 46, 14); g.fill();
  g.strokeStyle = 'rgba(126,231,135,.95)'; g.lineWidth = 2.5; g.stroke();
  g.fillStyle = '#fff'; g.fillText(name, 128, 36, w - 14);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return (tags[name] = t);
}

function randRoom() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = ''; for (let i = 0; i < 4; i++) s += A[Math.floor(Math.random() * A.length)];
  return s;
}

export class Multiplayer {
  constructor(opts) {
    this.scene = opts.scene;
    this.getCar = opts.getCar || (() => null);
    this.getPos = opts.getPos || (() => ({ x: 0, z: 0 }));
    this.onTeleport = opts.onTeleport || (() => {});
    this.net = new Net();
    this.peers = new Map();
    this.log = [];
    this._up = false;
    this.settings = this.load();

    this.net.onStatus = () => this.syncStatus();
    this.net.onPeer = p => this.ensure(p);
    this.net.onLeave = id => this.drop(id, true);
    this.net.onChat = m => this.addChat(m);
    this.net.onPeers = () => this.syncBadge();
    this.bindUI();
    this.fillPanel();
  }

  // ---------- settings ----------
  load() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { s = {}; }
    const name = s.name || ('لاعب ' + (100 + Math.floor(Math.random() * 900)));
    let room = cleanRoom(s.room || randRoom());
    let on = !!s.on;
    try {
      const q = new URLSearchParams(location.search).get('room');
      if (q) { room = cleanRoom(q); on = true; }
    } catch (e) {}
    const out = { name: cleanName(name), room, on };
    this.save(out);
    return out;
  }
  save(s) { try { localStorage.setItem(KEY, JSON.stringify(s || this.settings)); } catch (e) {} }
  roomCode() {
    if (this.net.online && this.net.room) return this.net.room;
    const inp = $('netRoom');
    if (inp && inp.value) return cleanRoom(inp.value);
    return cleanRoom(this.settings.room);
  }
  inviteLink() {
    const room = this.roomCode();
    try { const u = new URL(location.href); u.search = '?room=' + room; return u.toString(); }
    catch (e) { return location.origin + location.pathname + '?room=' + room; }
  }

  // ---------- lifecycle ----------
  autoStart() { if (this.settings.on) this.net.connect(this.settings.room, this.settings.name); }
  busy() { return $('chatOv').style.display === 'flex' || $('netOv').style.display === 'flex'; }

  // ---------- other players in the scene ----------
  makeAvatar(p) {
    const pool = (Models && Models.npcs) || [];
    const tpl = pool.length ? pool[hash(p.id) % pool.length] : null;
    const mesh = makePerson(tpl ? { glb: tpl.file } : { role: 'npc' });
    mesh.position.set(p.x, 0.34, p.z);
    mesh.rotation.y = p.h || 0;
    this.scene.add(mesh);
    return mesh;
  }
  ensure(p) {
    if (this.peers.has(p.id)) return;
    const mesh = this.makeAvatar(p);
    const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: nameTex(p.name), depthTest: false, transparent: true }));
    tag.scale.set(2.6, 0.73, 1); tag.renderOrder = 999;
    tag.position.set(p.x, 2.55, p.z);
    this.scene.add(tag);
    const carMesh = makeCar(CAR_COLORS[hash(p.id) % CAR_COLORS.length], CAR_TYPES[hash(p.id + 'c') % CAR_TYPES.length]);
    carMesh.visible = false;
    this.scene.add(carMesh);
    this.peers.set(p.id, { p, mesh, tag, car: carMesh, dx: p.x, dz: p.z, dh: p.h || 0, phase: 0, tname: p.name });
    this.addChat({ own: false, system: true, name: p.name, text: 'دخل الحارة' });
    this.syncBadge(); this.renderList();
  }
  drop(id, announce) {
    const o = this.peers.get(id);
    if (!o) return;
    this.scene.remove(o.mesh); this.scene.remove(o.tag); this.scene.remove(o.car);
    o.tag.material.dispose();
    this.peers.delete(id);
    if (announce) this.addChat({ own: false, system: true, name: o.p.name, text: 'خرج من الحارة' });
    this.syncBadge(); this.renderList();
  }
  clearAll() { for (const id of [...this.peers.keys()]) this.drop(id, false); }

  update(dt, st) {
    this.net.update();
    if (st && this.net.online) this.net.state(st.x, st.z, st.h, st.m, st.s);
    if (!this._up && Models && Models.npcs && Models.npcs.length && this.peers.size) {
      this._up = true;
      for (const o of this.peers.values()) {
        if (!o.mesh.userData.imported) {
          this.scene.remove(o.mesh);
          o.mesh = this.makeAvatar(o.p);
          o.mesh.position.set(o.dx, 0.34, o.dz);
        }
      }
    }
    if (!this.peers.size) return;
    const pos = this.getPos();
    const now = performance.now();
    for (const o of this.peers.values()) {
      const p = o.p;
      const k = 1 - Math.exp(-dt * 12);
      o.dx += (p.x - o.dx) * k;
      o.dz += (p.z - o.dz) * k;
      let dh = p.h - o.dh;
      while (dh > Math.PI) dh -= Math.PI * 2;
      while (dh < -Math.PI) dh += Math.PI * 2;
      o.dh += dh * k;
      if (p.name !== o.tname) {
        o.tname = p.name;
        o.tag.material.map = nameTex(p.name);
        o.tag.material.needsUpdate = true;
      }
      const far = Math.hypot(o.dx - pos.x, o.dz - pos.z);
      const near = far < 230;
      if (p.m === 1) {
        o.mesh.visible = false;
        o.car.visible = near;
        o.car.position.set(o.dx, 0, o.dz);
        o.car.rotation.y = o.dh;
      } else {
        o.car.visible = false;
        o.mesh.visible = near;
        o.mesh.position.set(o.dx, 0.34, o.dz);
        o.mesh.rotation.y = o.dh;
        const amp = Math.min(1, Math.abs(p.s) * 0.9);
        o.phase += dt * (2.5 + amp * 4);
        animateWalk(o.mesh.userData, o.phase, amp > 0.03 ? 0.35 + amp * 0.5 : 0, dt, amp <= 0.03);
      }
      o.tag.visible = near;
      o.tag.position.set(o.dx, p.m === 1 ? 2.35 : 2.55, o.dz);
      o.tag.userData.t = now;
    }
  }

  blips() { const a = []; for (const o of this.peers.values()) a.push({ x: o.p.x, z: o.p.z }); return a; }
  list() {
    const pos = this.getPos();
    return this.net.list().map(p => ({ id: p.id, name: p.name, m: p.m, dist: Math.round(Math.hypot(p.x - pos.x, p.z - pos.z)) }));
  }

  // ---------- chat ----------
  addChat(m) {
    const line = { name: m.system ? m.name : (m.own ? 'انت' : m.name), text: m.text, system: !!m.system, own: !!m.own };
    this.log.push(line);
    if (this.log.length > 60) this.log.shift();
    this.flash(line);
    if ($('chatOv').style.display === 'flex') this.renderChat();
  }
  flash(line) {
    const box = $('chatLog');
    if (!box) return;
    const d = document.createElement('div');
    if (line.system) { d.className = 'sys'; d.textContent = line.name + ' ' + line.text; }
    else {
      const b = document.createElement('b'); b.textContent = line.name;
      d.appendChild(b); d.appendChild(document.createTextNode(': ' + line.text));
    }
    box.appendChild(d);
    while (box.children.length > 4) box.removeChild(box.firstChild);
    setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 500); }, 7000);
  }
  renderChat() {
    const box = $('chatList');
    box.innerHTML = '';
    if (!this.log.length) { const e = document.createElement('div'); e.className = 'empty'; e.textContent = this.net.online ? 'مفيش رسايل لسه، اكتب اول واحدة' : 'انت مش متصل، اضغط "أصحابي" واتصل'; box.appendChild(e); return; }
    for (const l of this.log.slice(-40)) {
      const d = document.createElement('div');
      if (l.system) { d.className = 'sys'; d.textContent = l.name + ' ' + l.text; }
      else { const b = document.createElement('b'); b.textContent = l.name; d.appendChild(b); d.appendChild(document.createTextNode(': ' + l.text)); }
      box.appendChild(d);
    }
    box.scrollTop = box.scrollHeight;
  }
  sendChat() {
    const inp = $('chatIn');
    const v = inp.value;
    if (!v.trim()) return;
    const t = this.net.chat(v);
    if (t) { this.addChat({ own: true, name: this.settings.name, text: t }); inp.value = ''; }
    else if (!this.net.online) { this.addChat({ own: false, system: true, name: 'النظام', text: 'مش متصل بالسيرفر' }); }
  }

  // ---------- UI ----------
  bindUI() {
    const stop = e => { e.preventDefault(); e.stopPropagation(); };
    const btn = $('btnChat');
    if (btn) btn.addEventListener('pointerdown', e => { stop(e); this.openChat(); });
    $('chatClose').addEventListener('click', () => this.closeChat());
    $('chatSend').addEventListener('click', () => this.sendChat());
    $('chatIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); this.sendChat(); } });
    $('btnNet').addEventListener('click', () => { this.closeChat(); this.openPanel(); });
    $('netClose').addEventListener('click', () => this.closePanel());
    $('netGo').addEventListener('click', () => this.toggleConnect());
    $('netCopy').addEventListener('click', () => this.copyLink());
    $('netRoom').addEventListener('input', () => { const l = $('netLink'); if (l) l.textContent = this.inviteLink(); });
    const st = $('startNet');
    if (st) st.addEventListener('click', () => this.openPanel());

  }
  openChat() {
    $('chatOv').style.display = 'flex';
    this.renderChat();
    const inp = $('chatIn');
    inp.value = '';
    setTimeout(() => { try { inp.focus(); } catch (e) {} }, 60);
  }
  closeChat() {
    $('chatOv').style.display = 'none';
    try { $('chatIn').blur(); } catch (e) {}
  }
  openPanel() { this.fillPanel(); $('netOv').style.display = 'flex'; }
  closePanel() { $('netOv').style.display = 'none'; try { $('netName').blur(); $('netRoom').blur(); } catch (e) {} }

  fillPanel() {
    $('netName').value = this.settings.name;
    $('netRoom').value = this.roomCode();
    this.syncStatus();
    this.renderList();
  }
  syncStatus() {
    const s = this.net.status;
    const el = $('netStatus');
    if (el) {
      el.className = 'netstat ' + s;
      el.textContent = s === 'on' ? ('متصل · أوضة ' + this.net.room + ' · ' + (this.peers.size + 1) + ' لاعب')
        : s === 'connecting' ? 'بيدور على سيرفر...'
        : s === 'retry' ? 'السيرفر واقع، بيحاول تاني...'
        : 'مش متصل';
    }
    const go = $('netGo');
    if (go) go.textContent = (s === 'on' || s === 'connecting' || s === 'retry') ? 'اقفل الأونلاين' : 'اتصل';
    const link = $('netLink');
    if (link) link.textContent = this.inviteLink();
    this.syncBadge();
  }
  syncBadge() {
    const b = $('chatBadge'), c = $('btnChat');
    const n = this.peers.size;
    if (b) { b.textContent = String(n + (this.net.online ? 1 : 0)); b.style.display = this.net.online ? 'flex' : 'none'; }
    if (c) c.classList.toggle('on', this.net.online);
    const hint = $('netHint');
    if (hint) hint.textContent = this.net.online ? ('أونلاين: أوضة ' + this.net.room + ' · ' + (n + 1) + ' لاعب')
      : (this.settings.on ? ('هتلعب أونلاين في أوضة ' + this.settings.room + ' لما تدوس ابدأ') : 'أونلاين مقفول');
  }
  renderList() {
    const box = $('netList');
    if (!box) return;
    box.innerHTML = '';
    const rows = this.list();
    if (!rows.length) {
      const e = document.createElement('div'); e.className = 'empty';
      e.textContent = this.net.online ? 'لوحدك في الأوضة · ابعت الرابط لأصحابك' : 'مفيش حد متصل';
      box.appendChild(e); return;
    }
    for (const r of rows) {
      const d = document.createElement('div'); d.className = 'netrow';
      const nm = document.createElement('b'); nm.textContent = r.name;
      const dist = document.createElement('small'); dist.textContent = r.m ? (r.dist + ' م · في عربية') : (r.dist + ' م');
      const go = document.createElement('button'); go.textContent = 'روح عنده';
      go.addEventListener('click', () => { this.onTeleport(r.id); this.closePanel(); });
      d.appendChild(nm); d.appendChild(dist); d.appendChild(go);
      box.appendChild(d);
    }
  }
  toggleConnect() {
    const s = this.net.status;
    if (s === 'on' || s === 'connecting' || s === 'retry') {
      this.net.disconnect();
      this.settings.on = false; this.save();
      this.clearAll();
    } else {
      const name = cleanName($('netName').value);
      const room = cleanRoom($('netRoom').value);
      this.settings = { name, room, on: true };
      this.save();
      this.clearAll();
      this.net.connect(room, name);
    }
    this.syncStatus();
  }
  async copyLink() {
    const url = this.inviteLink();
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch (e) {}
    if (!ok) {
      const el = $('netLink');
      try { const r = document.createRange(); r.selectNodeContents(el); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); ok = document.execCommand('copy'); } catch (e) {}
    }
    const b = $('netCopy');
    const old = b.textContent;
    b.textContent = ok ? 'اتنسخ' : 'اختار الرابط بإيدك';
    setTimeout(() => { b.textContent = old; }, 1800);
  }
}
