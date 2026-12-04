/* Auren Media client: WebRTC mesh with simulcast, adaptive bitrate, chat, reconnect. */
const qs = new URLSearchParams(location.search);
const state = {
  ws: null, room: null, role: qs.get('role') || 'viewer', name: qs.get('name') || 'guest',
  token: qs.get('token') || '', self: null, peers: new Map(), pcs: new Map(),
  local: null, iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }],
  stats: { rtt: 0, kbps: 0, loss: 0 }, reconnect: 0, closed: false,
  peerNet: {}, sentBytes: 0, lastSent: 0, upMbps: 0, screenTrack: null, enforceUplink: false,
  sessionStart: 0, camPromise: null, camError: null, sfuMode: false, sfu: null,
  remoteTracks: {}, lastError: null
};
const $ = (id) => document.getElementById(id);
// Capture profile. The default is 720p30. A profile can be requested with
// ?cap=640x360@15 - the benchmark uses a lighter profile so that the measurement
// reflects the streaming system and not the decoding power of the machine that
// happens to run all the viewers.
const CAP = (function () {
  const m = /^(\d+)x(\d+)(?:@(\d+))?$/.exec(qs.get('cap') || '');
  if (!m) return { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  return { width: { ideal: +m[1] }, height: { ideal: +m[2] }, frameRate: { ideal: m[3] ? +m[3] : 30 } };
})();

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
    body: JSON.stringify({ title: $('name').value + ' live', privacy: 'public', maxViewers: 120, maxPeers: 100 }) });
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
      if (typeof Transport !== 'undefined') {
        state.sfuMode = (m.mediaMode === 'sfu');
        Transport.applyPlan(m);
        if (m.topology) Transport.applyTopology({ topology: m.topology, plan: m.plan });
      }
      const hasHost = (m.peers || []).some((x) => x.role === 'host');
      if (!hasHost && state.role === 'viewer') setBanner('Waiting for the broadcaster to join this room. Nothing to show yet.', 'warn');
      $('roomTag').textContent = 'room ' + roomId;
      $('sRoom').textContent = roomId; $('sPeer').textContent = m.self.peerId; $('sRole').textContent = m.self.role;
      try { sessionStorage.setItem('auren_resume', JSON.stringify({ room: roomId, peerId: m.self.peerId, sessionToken: m.self.sessionToken })); } catch (e) {}
      log('<b>joined</b> as ' + m.self.role + ' peer ' + m.self.peerId);
      m.peers.forEach((p) => addPeer(p));
      if (state.role === 'host') startLocal();
      renderPeers();
    } else if (m.t === 'peer-joined') {
      addPeer(m.peer); renderPeers(); log('<b>' + m.peer.name + '</b> joined');
      if (state.role === 'host') send({ t: 'host', data: { cam: !!state.local, error: state.camError || null } });
    }
    else if (m.t === 'peer-left') { dropPeer(m.peerId); renderPeers(); }
    else if (m.t === 'signal') { onSignal(m.from, m.data); }
    else if (m.t === 'chat') { log('<b>' + m.msg.display_name + ':</b> ' + escapeHtml(m.msg.body)); }
    else if (m.t === 'host') {
      log('<b>host announcement:</b> ' + escapeHtml(JSON.stringify(m.data)));
      if (m.data && m.data.cam === false) {
        setBanner('The broadcaster has no camera/microphone yet (' + (m.data.error || 'blocked') + '). Their tile stays blank until they allow access.', 'bad');
        [...state.peers.keys()].forEach((k) => setTileStatus(k, 'host has no camera', 'bad'));
      } else if (m.data && m.data.cam === true) {
        setBanner('', 'ok');
        [...state.peers.keys()].forEach((k) => setTileStatus(k, 'media receiving', 'ok'));
      }
    }
    else if (m.t === 'topology') {
      if (typeof Transport !== 'undefined') Transport.applyTopology(m);
    }
    else if (m.t === 'net') {
      state.peerNet[m.peerId] = m.net || {};
    }
    else if (m.t === 'ping') { try { state.ws.send(JSON.stringify({ t: 'pong' })); } catch (e) {} }
    else if (m.t === 'pong') { }
    else if (m.t === 'error') { state.lastError = m.error || 'error'; setStatus('error: ' + m.error, 'var(--bad)'); log('<b>error:</b> ' + m.error); }
    else if (m.t === 'kicked') { setStatus('kicked', 'var(--bad)'); }
    else if (m.t === 'room-ended') { setStatus('room ended', 'var(--bad)'); }
  };
}
function updateDiag(peerId, pc) {
  const el = document.getElementById('diag');
  if (!el) return;
  const d = document.getElementById('diagData') || el;
  pc.getStats().then((st) => {
    let pair = null, inbound = null;
    st.forEach((r) => {
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
      if (r.type === 'inbound-rtp') inbound = r;
    });
    const lines = [
      'peer ' + peerId + ' | ' + pc.connectionState + ' / ' + pc.iceConnectionState + ' | ' + pc.signalingState,
      pair ? ('route: ' + (pair.localCandidateId || '?') + ' <-> ' + (pair.remoteCandidateId || '?') + ' rtt ' + (pair.currentRoundTripTime ? Math.round(pair.currentRoundTripTime * 1000) : '?') + 'ms') : 'route: gathering...',
      inbound ? ('inbound video bytes: ' + (inbound.bytesReceived || 0) + ' | frames: ' + (inbound.framesDecoded || 0)) : 'inbound: none yet',
      'candidates: ' + (pc.getStats ? 'see browser console' : 'n/a')
    ];
    d.textContent = lines.join(String.fromCharCode(10));
  }).catch(() => {});
}
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ---- peers / mesh ---- */
document.addEventListener('click', (ev) => {
  const b = ev.target.closest && ev.target.closest('button[data-pid]');
  if (b) retryPeer(b.dataset.pid);
});
function setTileStatus(peerId, text, kind) {
  const el = document.getElementById('st_' + peerId);
  if (el) { el.textContent = text; el.className = 'ov ' + (kind || ''); }
}
function addPeer(p) {
  if (state.peers.has(p.peerId)) return;
  state.peers.set(p.peerId, p);
  const el = document.createElement('div'); el.className = 'peer';
  el.id = 'v_' + p.peerId;
  el.innerHTML = '<video id="video_' + p.peerId + '" autoplay playsinline muted></video>' +
    '<div class="ov" id="st_' + p.peerId + '">connecting...</div>' +
    '<div class="meta"><span>' + escapeHtml(p.name) + '</span><span id="meta_' + p.peerId + '">-</span>' +
    '<button class="mini" data-pid="' + p.peerId + '">retry</button></div>';
  $('grid').appendChild(el);
  if (typeof Transport !== 'undefined' && !Transport.shouldConnect(p.peerId)) return;
  if (state.role === 'host') { if (!state.sfuMode) makeOffer(p.peerId); }
  else {
    // the viewer starts a fallback offer if the other side's offer never arrives.
    // It only offers to peers the topology says it initiates to, otherwise the two
    // sides would glare at the same time.
    setTimeout(() => {
      if (typeof Transport !== 'undefined') {
        if (!Transport.links) return;
        if (Transport.links.indexOf(p.peerId) === -1) return;
      }
      const pc = state.pcs.get(p.peerId);
      if (!pc || pc.signalingState === 'have-local-offer') { try { viewerOffer(p.peerId); } catch (e) {} }
    }, 6000);
  }
}
async function viewerOffer(peerId) {
  const pc = state.pcs.get(peerId) || newPC(peerId);
  await negotiate(pc, peerId);
}
function retryPeer(peerId) {
  const pc = state.pcs.get(peerId);
  if (pc) { try { pc.close(); } catch (e) {} }
  state.pcs.delete(peerId);
  state.peerNet[peerId] = {};
  setTileStatus(peerId, 'retrying...', 'warn');
  if (state.role === 'host') makeOffer(peerId); else viewerOffer(peerId);
}
function dropPeer(id) {
  state.peers.delete(id);
  delete state.remoteTracks[id];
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
  pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') updateDiag(peerId, pc); };
  pc.ontrack = (e) => {
    const track = e.track;
    const settings = (track.getSettings && track.getSettings()) || {};
    const width = settings.width || 0;
    const cur = state.remoteTracks[peerId];
    // Simulcast delivers several layers of the same stream: keep the best one only.
    if (cur && cur.width > width) return;
    const stream = new MediaStream([track]);
    state.remoteTracks[peerId] = { track, width, stream };
    let v = document.getElementById('video_' + peerId);
    if (!v) {
      const el = document.createElement('video');
      el.id = 'video_' + peerId; el.autoplay = true; el.muted = true; el.playsInline = true;
      $('grid').appendChild(el); v = el;
    }
    v.srcObject = stream;
    const p = v.play();
    if (p && p.catch) p.catch(() => { setBanner('Click anywhere to start video playback (browser autoplay policy).', 'warn'); document.body.addEventListener('click', () => { v.play().catch(() => {}); }, { once: true }); });
    setTileStatus(peerId, 'media receiving', 'ok');
    const srcPeer = state.peers.get(peerId);
    // A relay peer re-publishes the stream it received from the broadcaster.
    if (srcPeer && srcPeer.role === 'host') Transport.setRelaySource(stream);
  };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    const m = document.getElementById('meta_' + peerId); if (m) m.textContent = st;
    if (st === 'connected') setTileStatus(peerId, 'connected', 'ok');
    else if (st === 'connecting' || st === 'new') setTileStatus(peerId, 'connecting...', 'warn');
    else if (st === 'disconnected') { setTileStatus(peerId, 'disconnected - retrying', 'warn'); try { pc.restartIce && pc.restartIce(); } catch (e) {} }
    else if (st === 'failed') {
      setTileStatus(peerId, 'no network route - retry', 'bad');
      setBanner('Could not establish a media path to ' + peerId + '. This is usually the network (no UDP / symmetric NAT). Retrying...', 'bad');
      try { pc.restartIce && pc.restartIce(); } catch (e) {}
    }
  };
  pc.onicecandidateerror = (e) => { setBanner('ICE error: ' + (e.errorCode || e.errorText || 'unknown'), 'warn'); };
  return pc;
}
async function startLocal() {
  if (state.local) return state.local;
  if (state.camPromise) return state.camPromise;
  state.camPromise = (async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: CAP, audio: { echoCancellation: true, noiseSuppression: true } });
    state.local = stream;
    state.camError = null;
    setBanner('', 'ok');
    setStatus('live', 'var(--ok)');
    send({ t: 'host', data: { cam: true } });
    const v = document.createElement('video'); v.autoplay = true; v.muted = true; v.playsInline = true; v.srcObject = stream;
    v.id = 'video_local'; v.className = 'peer';
    $('grid').appendChild(v);
    setStatus('live', 'var(--ok)');
    return stream;
  } catch (e) {
    state.camError = String(e && e.message || e);
    setStatus('no camera', 'var(--bad)');
    setBanner('Camera or microphone unavailable: ' + state.camError + '. Viewers will see a blank tile until you allow access.', 'bad');
    send({ t: 'host', data: { cam: false, error: state.camError } });
    log('<b>camera problem</b> - ' + state.camError);
    return null;
  }
  })();
  return state.camPromise;
}
function setBanner(msg, kind) {
  const el = document.getElementById('banner');
  if (!el) return;
  el.textContent = msg || '';
  el.style.display = msg ? 'block' : 'none';
  el.className = 'banner ' + (kind || '');
}
async function makeOffer(peerId) {
  if (state.role === 'host') await startLocal();
  const old = state.pcs.get(peerId);
  if (old) { try { old.close(); } catch (e) {} state.pcs.delete(peerId); }
  const pc = newPC(peerId);
  const stream = Transport.publishStream();
  if (stream) stream.getTracks().forEach((tr) => pc.addTrack(tr, stream));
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
    if (data.sdp.type === 'offer' && pc.signalingState === 'have-local-offer') {
      // glare: both sides offered at the same time. Roll our offer back, take theirs.
      try { await pc.setLocalDescription({ type: 'rollback' }); } catch (e) {}
    }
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
    // A relay re-publishes a track it received. Simulcast layers cannot be built on
    // top of a remote track, so a relay sends a single encoding.
    if (typeof Transport !== 'undefined' && Transport.isRelay && Transport.isRelay()) return;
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
async function testNetwork() {
  const kinds = [];
  let pc;
  try { pc = new RTCPeerConnection({ iceServers: state.iceServers }); } catch (e) { setBanner('WebRTC unavailable in this browser: ' + e.message, 'bad'); return; }
  try { pc.createDataChannel('probe'); } catch (e) {}
  const finish = () => {
    const uniq = [...new Set(kinds)];
    const ok = uniq.includes('srflx') || uniq.includes('prflx');
    setBanner('ICE candidates: ' + (uniq.join(', ') || 'none') + ' | ' + (ok ? 'public route OK - media should flow' : 'NO public candidate - this network likely blocks UDP; a relay (TURN) is required'), ok ? 'ok' : 'bad');
    try { pc.close(); } catch (e) {}
  };
  pc.onicecandidate = (e) => { if (e.candidate) kinds.push(e.candidate.type); else finish(); };
  setTimeout(finish, 6000);
  try { await pc.setLocalDescription(await pc.createOffer()); } catch (e) { setBanner('Offer failed: ' + e.message, 'bad'); }
}
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('script load failed: ' + src));
    document.head.appendChild(s);
  });
}
// SFU mode: used only when the server has an SFU configured (mediaMode 'sfu').
// Falls back to the mesh if the SDK or the SFU is unreachable.
async function connectSfu(m) {
  try {
    await loadScript('https://unpkg.com/livekit-client@1.5.0/dist/livekit-client.min.js');
    const LK = window.LiveKit;
    const room = new LK.Room({ adaptiveStream: true, dynacast: true });
    await room.connect(m.livekitUrl, m.livekitToken);
    room.on(LK.RoomEvent.TrackSubscribed, (track) => {
      const el = document.createElement('video');
      el.autoplay = true; el.playsInline = true; el.muted = true;
      track.attach(el);
      const wrap = document.createElement('div'); wrap.className = 'peer';
      wrap.appendChild(el);
      const meta = document.createElement('div'); meta.className = 'meta';
      meta.textContent = 'sfu ' + (track.kind || '');
      wrap.appendChild(meta);
      document.getElementById('grid').appendChild(wrap);
      setBanner('Connected through the SFU (UDP relay available).', 'ok');
    });
    if (state.role === 'host') await room.localParticipant.setCameraEnabled(true).catch(() => {});
    state.sfu = room;
    log('<b>SFU mode</b> connected - media is relayed by the SFU, not peer to peer');
  } catch (e) {
    state.sfuMode = false;
    log('<b>SFU unavailable (' + e.message + ') - staying on the mesh path</b>');
    setBanner('SFU unavailable, using peer-to-peer mode.', 'warn');
  }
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
