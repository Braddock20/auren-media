/* Auren Media client: WebRTC mesh with simulcast, adaptive bitrate, chat, reconnect. */
const qs = new URLSearchParams(location.search);
const state = {
  ws: null, room: null, role: qs.get('role') || 'viewer', name: qs.get('name') || 'guest',
  token: qs.get('token') || '', self: null, peers: new Map(), pcs: new Map(),
  local: null, iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }],
  stats: { rtt: 0, kbps: 0, loss: 0 }, reconnect: 0, closed: false,
  peerNet: {}, sentBytes: 0, lastSent: 0, upMbps: 0, screenTrack: null, enforceUplink: false,
  sessionStart: 0
};
const $ = (id) => document.getElementById(id);

function log(t) { const c = $('chat'); c.insertAdjacentHTML('beforeend', '<div>' + t + '</div>'); c.scrollTop = c.scrollHeight; }
function setStatus(s, color) { const e = $('status'); e.textContent = s; e.style.color = color || 'var(--dim)'; }

/* ---- room list ---- */
async function loadRooms() {
  try {
    const r = await fetch('/api/rooms'); const d = await r.json();
    const sel = $('roomSel'); sel.innerHTML = '';
    (d.rooms || []).forEach((x) => {
      const o = document.createElement('option'); o.value = x.id;
      o.textContent = x.title + ' (' + x.viewers + ' viewers)'; sel.appendChild(o);
    });
    if (!(d.rooms || []).length) { const o = document.createElement('option'); o.textContent = 'no live rooms'; sel.appendChild(o); }
  } catch (e) { /* offline */ }
}

/* ---- auth + room creation ---- */
async function api(path, opts) {
  const res = await fetch(path, opts);
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || res.status);
  return d;
}
async function ensureAuth() {
  if (localStorage.getItem('auren_token')) return;
  const email = 'host_' + Date.now() + '@auren.local';
  const d = await api('/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'auren-demo-pw', display_name: $('name').value || 'host' }) });
  localStorage.setItem('auren_token', d.token); localStorage.setItem('auren_user', JSON.stringify(d.user));
}
async function hostBroadcast() {
  await ensureAuth();
  const d = await api('/api/rooms', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + localStorage.getItem('auren_token') },
    body: JSON.stringify({ title: $('name').value + ' live', privacy: 'public', maxViewers: 50 }) });
  $('roomId').value = d.room.id; $('roomTok').value = d.hostToken; $('roleSel').value = 'host';
  log('<b>room created</b> <code>' + d.room.id + '</code>');
  connect(d.room.id, d.hostToken, 'host');
}
function joinSelected() { const id = $('roomSel').value; if (id) { $('roomId').value = id; joinById(); } }
function joinById() {
  const id = $('roomId').value.trim(); if (!id) return;
  connect(id, $('roomTok').value.trim(), $('roleSel').value);
}
function leave() { state.closed = true; if (state.ws) state.ws.close(); state.pcs.forEach((p) => p.close()); state.pcs.clear(); state.peers.clear(); $('grid').innerHTML = ''; setStatus('left'); }

/* ---- signaling socket ---- */
function connect(roomId, token, role) {
  state.room = roomId; state.role = role; state.token = token; state.name = qs.get('name') || $('name').value || 'guest'; $('name').value = state.name;
  state.closed = false;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let q = '/ws?room=' + encodeURIComponent(roomId) + '&token=' + encodeURIComponent(token) + '&name=' + encodeURIComponent(state.name) + '&role=' + role;
  try {
    const rs = JSON.parse(sessionStorage.getItem('auren_resume') || 'null');
    if (rs && rs.room === roomId && rs.peerId && rs.sessionToken) {
      q += '&peer=' + encodeURIComponent(rs.peerId) + '&session=' + encodeURIComponent(rs.sessionToken);
    }
  } catch (e) {}
  const ws = new WebSocket(proto + '://' + location.host + q);
  state.ws = ws;
  ws.onopen = () => {
    setStatus('connected', 'var(--ok)'); state.reconnect = 0; reportNet();
    if (!state.sessionStart) state.sessionStart = Date.now();
    setInterval(() => {
      const mins = Math.round((Date.now() - state.sessionStart) / 60000);
      const el = document.getElementById('sUptime'); if (el) el.textContent = mins + ' min';
    }, 10000);
  };
  ws.onclose = () => {
    if (state.closed) return;
    setStatus('reconnecting', 'var(--warn)');
    state.reconnect++;
    const wait = Math.min(1000 * state.reconnect, 8000);
    setTimeout(() => { if (!state.closed) connect(roomId, token, role); }, wait);
  };
  ws.onerror = () => {};
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'joined') {
      state.self = m.self; state.iceServers = m.iceServers || state.iceServers;
      $('roomTag').textContent = 'room ' + roomId;
      $('sRoom').textContent = roomId; $('sPeer').textContent = m.self.peerId; $('sRole').textContent = m.self.role;
      try { sessionStorage.setItem('auren_resume', JSON.stringify({ room: roomId, peerId: m.self.peerId, sessionToken: m.self.sessionToken })); } catch (e) {}
      log('<b>joined</b> as ' + m.self.role + ' peer ' + m.self.peerId);
      m.peers.forEach((p) => addPeer(p));
      if (state.role === 'host') startLocal();
      renderPeers();
    } else if (m.t === 'peer-joined') { addPeer(m.peer); renderPeers(); log('<b>' + m.peer.name + '</b> joined'); }
    else if (m.t === 'peer-left') { dropPeer(m.peerId); renderPeers(); }
    else if (m.t === 'signal') { onSignal(m.from, m.data); }
    else if (m.t === 'chat') { log('<b>' + m.msg.display_name + ':</b> ' + escapeHtml(m.msg.body)); }
    else if (m.t === 'host') { log('<b>host announcement:</b> ' + escapeHtml(JSON.stringify(m.data))); }
    else if (m.t === 'net') {
      state.peerNet[m.peerId] = m.net || {};
    }
    else if (m.t === 'ping') { try { state.ws.send(JSON.stringify({ t: 'pong' })); } catch (e) {} }
    else if (m.t === 'pong') { }
    else if (m.t === 'error') { setStatus('error: ' + m.error, 'var(--bad)'); log('<b>error:</b> ' + m.error); }
    else if (m.t === 'kicked') { setStatus('kicked', 'var(--bad)'); }
    else if (m.t === 'room-ended') { setStatus('room ended', 'var(--bad)'); }
  };
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ---- peers / mesh ---- */
function addPeer(p) {
  if (state.peers.has(p.peerId)) return;
  state.peers.set(p.peerId, p);
  const el = document.createElement('div'); el.className = 'peer';
  el.id = 'v_' + p.peerId;
  el.innerHTML = '<video id="video_' + p.peerId + '" autoplay playsinline muted></video><div class="meta"><span>' + escapeHtml(p.name) + '</span><span id="meta_' + p.peerId + '">-</span></div>';
  $('grid').appendChild(el);
  if (state.role === 'host') makeOffer(p.peerId);
}
function dropPeer(id) {
  state.peers.delete(id);
  const pc = state.pcs.get(id); if (pc) { try { pc.close(); } catch (e) {} state.pcs.delete(id); }
  const el = document.getElementById('v_' + id); if (el) el.remove();
}
function renderPeers() {
  $('peers').innerHTML = [...state.peers.values()].map((p) => '<div>' + escapeHtml(p.name) + ' <span class="muted">' + p.role + '</span></div>').join('') || 'none';
}
function send(o) { if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(o)); }

function newPC(peerId) {
  const pc = new RTCPeerConnection({ iceServers: state.iceServers, bundlePolicy: 'max-bundle' });
  state.pcs.set(peerId, pc);
  pc.onicecandidate = (e) => { if (e.candidate) send({ t: 'signal', to: peerId, data: { candidate: e.candidate } }); };
  pc.ontrack = (e) => {
    const v = document.getElementById('video_' + peerId);
    if (v) { v.srcObject = e.streams[0]; }
    else { const el = document.createElement('video'); el.id = 'video_' + peerId; el.autoplay = true; el.muted = true; el.playsInline = true; el.srcObject = e.streams[0]; $('grid').appendChild(el); }
    v && v.play && v.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    const m = document.getElementById('meta_' + peerId); if (m) m.textContent = st;
    if (st === 'failed' || st === 'disconnected') { try { pc.restartIce && pc.restartIce(); } catch (e) {} }
  };
  return pc;
}
async function startLocal() {
  if (state.local) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }, audio: { echoCancellation: true, noiseSuppression: true } });
    state.local = stream;
    const v = document.createElement('video'); v.autoplay = true; v.muted = true; v.playsInline = true; v.srcObject = stream;
    v.id = 'video_local'; v.className = 'peer';
    $('grid').appendChild(v);
    setStatus('live', 'var(--ok)');
  } catch (e) { log('<b>camera denied</b> - ' + e.message); }
}
async function makeOffer(peerId) {
  await startLocal();
  const pc = newPC(peerId);
  if (state.local) state.local.getTracks().forEach((tr) => pc.addTrack(tr, state.local));
  await negotiate(pc, peerId, { offer: true });
}
async function negotiate(pc, peerId, opts) {
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await applySimulcast(pc);
  send({ t: 'signal', to: peerId, data: { sdp: pc.localDescription } });
}
async function onSignal(from, data) {
  if (!data) return;
  if (data.sdp) {
    let pc = state.pcs.get(from);
    if (!pc) { pc = newPC(from); }
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    if (data.sdp.type === 'offer') {
      if (state.local) state.local.getTracks().forEach((tr) => pc.addTrack(tr, state.local));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      send({ t: 'signal', to: from, data: { sdp: pc.localDescription } });
    }
  } else if (data.candidate) {
    const pc = state.pcs.get(from);
    if (pc) { try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (e) {} }
  }
}
async function applySimulcast(pc) {
  try {
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].rid = 'q'; params.encodings[0].scaleResolutionDownBy = 4; params.encodings[0].maxBitrate = 300000;
    params.encodings.push({ rid: 'h', scaleResolutionDownBy: 1, maxBitrate: 1500000 });
    params.encodings.push({ rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 2500000 });
    await sender.setParameters(params);
  } catch (e) { /* simulcast unsupported */ }
}

/* ---- adaptive bitrate + health polling ---- */
setInterval(async () => {
  let bytes = 0, rtt = 0, lost = 0, total = 0;
  for (const [id, pc] of state.pcs) {
    const st = await pc.getStats();
    st.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') { bytes += r.bytesReceived || 0; lost += r.packetsLost || 0; total += r.packetsReceived || 0; }
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime * 1000;
      if (r.type === 'remote-inbound-rtp' && r.roundTripTime != null) rtt = r.roundTripTime * 1000;
    });
  }
  let sent = 0;
  for (const pc of state.pcs.values()) {
    const st2 = await pc.getStats();
    st2.forEach((r) => { if (r.type === 'outbound-rtp' && r.kind === 'video') sent += r.bytesSent || 0; });
  }
  const nowMs = Date.now();
  if (state.lastSent) { const dt = (nowMs - state.lastSent) / 1000; if (dt > 0) state.upMbps = +(Math.max(0, (sent - state.sentBytes) * 8 / 1e6 / dt).toFixed(2)); }
  state.sentBytes = sent; state.lastSent = nowMs;
  state.stats = { kbps: Math.round(bytes * 8 / 1000 / 5), rtt: Math.round(rtt), loss: total ? +(100 * lost / (lost + total)).toFixed(1) : 0 };
  $('bitTag').textContent = 'kbps: ' + state.stats.kbps;
  $('netTag').textContent = 'rtt: ' + state.stats.rtt + 'ms loss: ' + state.stats.loss + '%';
  $('sRtt').textContent = state.stats.rtt + ' ms';
  $('sIce').textContent = [...state.pcs.values()].map((p) => p.connectionState).join(',') || '-';
  await adaptBitrate();
}, 5000);

async function adaptBitrate() {
  if (state.role !== 'host') return;
  const bad = state.stats.loss > 3 || state.stats.rtt > 400;
  for (const [pid, pc] of state.pcs) {
    const viewer = state.peerNet[pid] || {};
    const downKbps = Math.round((viewer.down || 0) * 1000 * 0.7);
    const viewerCap = downKbps > 0 ? Math.max(200, Math.min(2500, downKbps)) : 0;
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!sender) continue;
    try {
      const params = sender.getParameters();
      if (!params.encodings || !params.encodings.length) continue;
      const layers = [300000, 1500000, 2500000];
      if (bad) {
        params.encodings.forEach((e) => { e.maxBitrate = 300000; e.scaleResolutionDownBy = 4; });
      } else if (viewerCap) {
        const total = Math.min(viewerCap, 2500000);
        params.encodings.forEach((e, i) => {
          const w = [0.12, 0.38, 0.5][i] || 0.5;
          e.maxBitrate = Math.max(150000, Math.round(total * w));
          e.scaleResolutionDownBy = i === 0 ? 4 : 1;
        });
      } else {
        params.encodings.forEach((e, i) => { e.maxBitrate = layers[i] || 1500000; e.scaleResolutionDownBy = i === 0 ? 4 : 1; });
      }
      await sender.setParameters(params);
    } catch (e) {}
  }
}
// Render free instances sleep after 15 idle minutes and the idle timer counts inbound
// HTTP requests. A visible stream therefore keeps itself alive with a cheap ping every
// 5 minutes - this is what lets a broadcast run for hours without a paid service.
setInterval(() => { fetch('/api/ping').catch(() => {}); }, 5 * 60 * 1000);

function reportNet() {
  const conn = navigator.connection || {};
  send({ t: 'net', up: state.upMbps || 0, down: conn.downlink || 0, rtt: state.stats.rtt || 0, enforce: state.enforceUplink });
}
function toggleUplinkLimit() {
  state.enforceUplink = !state.enforceUplink;
  reportNet();
  log(state.enforceUplink
    ? '<b>uplink limit on</b> - the server will cap viewers to what this host can upload'
    : '<b>uplink limit off</b>');
}
setInterval(reportNet, 5000);

function toggleTrack(kind) {
  if (!state.local) return;
  state.local.getTracks().filter((t) => t.kind === kind).forEach((t) => { t.enabled = !t.enabled; });
}
async function shareScreen() {
  if (!state.local) { log('<b>start the broadcast first</b>'); return; }
  try {
    const disp = await navigator.mediaDevices.getDisplayMedia({ video: true });
    const track = disp.getVideoTracks()[0];
    state.screenTrack = track;
    for (const pc of state.pcs.values()) {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (sender) await sender.replaceTrack(track);
    }
    track.onended = async () => {
      const cam = state.local.getVideoTracks()[0];
      for (const pc of state.pcs.values()) {
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender && cam) await sender.replaceTrack(cam);
      }
    };
    log('<b>screen sharing</b> started');
  } catch (e) { log('<b>screen share cancelled</b>'); }
}
function sendChat() {
  const i = $('chatInput'); const text = i.value.trim(); if (!text) return;
  send({ t: 'chat', text }); i.value = '';
}
loadRooms(); setInterval(loadRooms, 10000);
if (qs.get('room')) {
  $('name').value = qs.get('name') || 'guest';
  connect(qs.get('room'), qs.get('token') || '', qs.get('role') || 'viewer');
}
