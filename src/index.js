import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { initDb, migrate, q } from './db.js';
import { selectPlan, buildTopology } from './transport.js';
import * as S from './store.js';

const CFG = {
  port: +(process.env.PORT || 10000),
  jwt: process.env.JWT_SECRET || 'auren-dev-secret-change-me',
  db: process.env.DATABASE_URL || '',
  b2KeyId: process.env.B2_KEY_ID || '',
  b2AppKey: process.env.B2_APPLICATION_KEY || '',
  b2Bucket: process.env.B2_BUCKET || 'auren-recordings',
  maxRooms: +(process.env.MAX_ROOMS || 2000),
  maxViewersPerRoom: +(process.env.MAX_VIEWERS_PER_ROOM || 50),
  maxPeersPerRoom: +(process.env.MAX_PEERS_PER_ROOM || 6),
  maxHostsPerRoom: +(process.env.MAX_HOSTS_PER_ROOM || 3),
  roomIdleMs: +(process.env.ROOM_IDLE_MS || 900000),
  roomEmptyMs: +(process.env.ROOM_EMPTY_MS || 60000),
  maxUploadMbps: +(process.env.MAX_UPLOAD_MBPS || 2.2),
  uplinkFloor: +(process.env.UPLINK_LIMIT_FLOOR || 2),
  meshMaxPeers: +(process.env.MESH_MAX_PEERS || 6),
  relayMinUplinkMbps: +(process.env.RELAY_MIN_UPLINK_MBPS || 8),
  relayMaxViewers: +(process.env.RELAY_MAX_VIEWERS || 12),
  relayMaxCount: +(process.env.RELAY_MAX_COUNT || 3),
  maxBodyBytes: +(process.env.MAX_BODY_BYTES || 8000000),
  benchToken: process.env.BENCH_TOKEN || '',
  iceServers: JSON.parse(process.env.ICE_SERVERS || JSON.stringify([
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ]))
};

const rooms = new Map();
let edge = null;
let lastRealActivity = Date.now();
let wsBytesIn = 0, wsBytesOut = 0, wsMsgsIn = 0, wsMsgsOut = 0;
const started = Date.now();
let b2Auth = null;

// TURN is optional and credential-gated: set TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL
// and every client receives it in the joined handshake. No client change is needed.
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map((x) => x.trim()).filter(Boolean);
if (TURN_URLS.length) {
  CFG.iceServers.push({ urls: TURN_URLS, username: process.env.TURN_USERNAME || '', credential: process.env.TURN_CREDENTIAL || '' });
  console.log('[ice] TURN enabled: ' + TURN_URLS.join(',') + ' user: ' + (process.env.TURN_USERNAME || '(none)'));
}

// Optional SFU mode. If a LiveKit server (or any SFU) is available on a UDP-capable box,
// rooms can be served by it instead of the browser-to-browser mesh. The token is minted
// here so the product layer (auth, rooms, chat) stays identical either way.
const LK_URL = process.env.LIVEKIT_URL || '';
const LK_KEY = process.env.LIVEKIT_API_KEY || '';
const LK_SECRET = process.env.LIVEKIT_API_SECRET || '';
/* ---------- helpers ---------- */
const b64u = (b) => Buffer.from(b).toString('base64url');
const now = () => Date.now();
function signJWT(payload, secret = CFG.jwt) {
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify(payload));
  const s = crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
  return h + '.' + p + '.' + s;
}
function verifyJWT(tok, secret = CFG.jwt) {
  const parts = String(tok || '').split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const exp = crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
  if (exp !== s) return null;
  try {
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString());
    if (payload.exp && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch { return null; }
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  return { salt, hash };
}
function checkPassword(pw, salt, hash) {
  try { return crypto.scryptSync(pw, salt, 32).toString('hex') === hash; }
  catch { return false; }
}
function rid(n = 10) { return crypto.randomBytes(n).toString('base64url').slice(0, n); }
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > CFG.maxBodyBytes) throw new Error('body too large');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return { _raw: raw }; }
}
let cpuLast = process.cpuUsage();
let cpuLastAt = Date.now();
function cpuPct() {
  const u = process.cpuUsage(cpuLast);
  const nowMs = Date.now();
  const dt = (nowMs - cpuLastAt) / 1000;
  cpuLast = process.cpuUsage(); cpuLastAt = nowMs;
  if (dt <= 0) return 0;
  const pct = ((u.user + u.system) / 1e6) / dt * 100;
  return +Math.min(999, pct).toFixed(1);
}
function rssMb() { return +(process.memoryUsage().rss / 1048576).toFixed(1); }

function livekitToken(roomName, identity, name, canPublish) {
  if (!LK_URL || !LK_KEY || !LK_SECRET) return null;
  const now = Math.floor(Date.now() / 1000);
  return signJWT({
    exp: now + 3600, nbf: now - 10, iss: LK_KEY, sub: identity, name: name,
    video: { roomJoin: true, room: roomName, canPublish: !!canPublish, canSubscribe: true, canPublishData: true }
  }, LK_SECRET);
}

/* ---------- room state ---------- */
function newRoom({ title, privacy, password, hostToken, owner_user_id, maxViewers, maxPeers }) {
  return {
    id: rid(10), title: title || 'Untitled room', privacy: privacy || 'public', password: password || null,
    hostToken, owner_user_id: owner_user_id || null, maxViewers: maxViewers || CFG.maxViewersPerRoom,
    maxPeers: maxPeers || CFG.maxPeersPerRoom, status: 'live', createdAt: now(),
    peers: new Map(), chat: []
  };
}
function roomStats() {
  let hosts = 0, viewers = 0, peers = 0;
  for (const r of rooms.values()) {
    for (const p of r.peers.values()) {
      peers++;
      if (p.role === 'host') hosts++; else viewers++;
    }
  }
  return { rooms: rooms.size, hosts, viewers, peers, connections: peers };
}
// Recompute the transport plan for a room and tell everyone.
// The plan is authoritative: the application layer never picks a transport itself.
// Compute the transport plan and the topology for a room. Pure decision, no IO:
// the server is the only authority on which transport carries a room's media.
function computeRoom(room) {
  const candidates = [...room.peers.values()]
    .filter((p) => p.role === 'viewer')
    .map((p) => ({
      peerId: p.peerId,
      upMbps: (p.net && p.net.up) || 0,
      demoted: !!(room.demoted && room.demoted.has(p.peerId))
    }));
  const hostUp = Math.max(0, ...[...room.peers.values()]
    .filter((p) => p.role === 'host')
    .map((p) => (p.net && p.net.up) || 0));
  const plan = selectPlan({
    roomSize: room.peers.size,
    sfuAvailable: !!LK_URL,
    hostUpMbps: hostUp,
    relayCandidates: candidates,
    policy: {
      meshMaxPeers: CFG.meshMaxPeers,
      relayMinUplinkMbps: CFG.relayMinUplinkMbps,
      relayMaxViewers: CFG.relayMaxViewers,
      relayMaxCount: CFG.relayMaxCount
    }
  });
  const topology = buildTopology(room, plan);
  room.plan = plan;
  room.topo = topology;
  logTransportChange(room, plan);
  return { plan, topology };
}

function refreshRoom(room) {
  const { plan, topology } = computeRoom(room);
  const msg = {
    t: 'topology',
    topology,
    plan: { mode: plan.mode, reason: plan.reason, maxViewers: plan.maxViewers }
  };
  for (const p of room.peers.values()) {
    if (p.ws.readyState === 1) { try { p.ws.send(JSON.stringify(msg)); } catch (e) {} }
  }
  return plan;
}

// The transport audit trail: one row per policy change (and at most one row per
// minute per room otherwise). It answers "which transport carried this stream,
// and why did the policy choose it" without guessing.
function logTransportChange(room, plan) {
  const ts = now();
  const changed = room.lastPlanMode !== plan.mode;
  if (!changed && ts - (room.lastPlanLog || 0) < 60000) return;
  room.lastPlanMode = plan.mode;
  room.lastPlanLog = ts;
  S.logTransportEvent({
    room_id: room.id,
    mode: plan.mode,
    reason: plan.reason,
    room_size: room.peers.size,
    relays: (plan.relays || []).length,
    peers: room.peers.size
  }).catch(() => {});
}

function liveRooms() {
  return [...rooms.values()].filter((r) => r.status === 'live');
}

/* ---------- B2 (optional recording storage) ---------- */
async function b2Authorize() {
  if (!CFG.b2KeyId || !CFG.b2AppKey) return null;
  if (b2Auth && b2Auth.expires > Date.now() + 60000) return b2Auth;
  const r = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(CFG.b2KeyId + ':' + CFG.b2AppKey).toString('base64') },
    body: '{}'
  });
  const j = await r.json();
  if (!j.authorizationToken) { console.error('[b2] auth failed', JSON.stringify(j).slice(0, 200)); return null; }
  b2Auth = { token: j.authorizationToken, apiUrl: j.apiUrl, expires: Date.now() + 23 * 3600 * 1000 };
  return b2Auth;
}
async function b2Call(path, body) {
  const a = await b2Authorize();
  if (!a) return null;
  const r = await fetch(a.apiUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: a.token }, body: JSON.stringify(body || {}) });
  return await r.json();
}
async function b2EnsureBucket() {
  const found = await b2Call('/b2api/v2/b2_list_buckets', { accountId: CFG.b2KeyId });
  if (found && found.buckets) {
    const b = found.buckets.find((x) => x.bucketName === CFG.b2Bucket);
    if (b) return b.bucketId;
  }
  const created = await b2Call('/b2api/v2/b2_create_bucket', { accountId: CFG.b2KeyId, bucketName: CFG.b2Bucket, bucketType: 'allPrivate' });
  return created ? created.bucketId : null;
}
async function b2Upload(name, buf) {
  const bucketId = await b2EnsureBucket();
  if (!bucketId) return null;
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const auth = await b2Call('/b2api/v2/b2_get_upload_url', { bucketId });
  if (!auth || !auth.uploadUrl) return null;
  const r = await fetch(auth.uploadUrl, { method: 'POST', headers: { 'content-type': 'application/b2a-file', 'x-bz-file-name': encodeURIComponent(name), 'x-bz-content-sha1': sha1, authorization: auth.authorizationToken }, body: buf });
  const j = await r.json();
  return j.fileId ? { fileId: j.fileId, bucket: CFG.b2Bucket, name } : null;
}

/* ---------- HTTP API ---------- */
const PUBLIC = new URL('../public/', import.meta.url).pathname;
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const INTERNAL = ['/health', '/metrics', '/api/ping', '/api/keepalive', '/api/edge-status', '/api/status-lite', '/favicon.ico'];
  if (!INTERNAL.includes(p) && p !== '/ws') lastRealActivity = Date.now();
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': '*', 'access-control-allow-headers': '*' }); return res.end(); }

    if (p === '/health') {
      const db = await q('SELECT 1 AS ok', []);
      return json(res, 200, { ok: true, uptime_s: Math.round((Date.now() - started) / 1000), db: !!db, rooms: rooms.size });
    }
    if (p === '/api/keepalive') {
      const touched = await q('SELECT 1 AS ok', []);
      return json(res, 200, { ok: true, ts: now(), rooms: rooms.size, db: !!touched });
    }
    if (p === '/api/status-lite') {
      return json(res, 200, { last_activity_ts: lastRealActivity, idle_s: Math.round((now() - lastRealActivity) / 1000), rooms: rooms.size, edge: edge || null });
    }
    if (p === '/api/udp-probe') {
      return json(res, 200, { udp: udpProbe, note: 'a datagram must be sent to this service to prove UDP forwarding' });
    }
    if (p === '/api/ping') {
      return json(res, 200, { ok: true, ts: now(), rooms: rooms.size });
    }
    if (p === '/api/edge-status' && req.method === 'POST') {
      const body = await readBody(req);
      edge = { ok: !!body.ok, ts: now(), rooms: +(body.rooms || 0), note: String(body.note || 'edge').slice(0, 60) };
      await S.recordEdge(edge);
      return json(res, 200, { ok: true, edge });
    }
    if (p === '/api/edge-status') {
      let e = edge;
      if (!e) {
        const row = await S.lastEdge();
        if (row) e = { ok: row.ok, ts: new Date(row.ts).getTime(), rooms: row.rooms, note: row.note, persisted: true };
      }
      return json(res, 200, { edge: e || null, age_s: e ? Math.round((now() - e.ts) / 1000) : null });
    }
    if (p === '/metrics') {
      const s = roomStats();
      if (!edge) { const row = await S.lastEdge(); if (row) edge = { ok: row.ok, ts: new Date(row.ts).getTime(), rooms: row.rooms, note: row.note, persisted: true }; }
      return json(res, 200, { ...s, rss_mb: rssMb(), cpu_pct: cpuPct(), ws_bytes_in: wsBytesIn, ws_bytes_out: wsBytesOut, ws_msgs_in: wsMsgsIn, ws_msgs_out: wsMsgsOut, edge_ok: edge ? edge.ok : null, edge_age_s: edge ? Math.round((now() - edge.ts) / 1000) : null, uptime_s: Math.round((Date.now() - started) / 1000), limits: { maxRooms: CFG.maxRooms, maxViewersPerRoom: CFG.maxViewersPerRoom, maxPeersPerRoom: CFG.maxPeersPerRoom, maxHostsPerRoom: CFG.maxHostsPerRoom } });
    }
    if (p === '/api/bench/report' && req.method === 'POST') {
      if (!CFG.benchToken) return json(res, 404, { error: 'bench reporting is disabled (BENCH_TOKEN not set)' });
      const tok = (req.headers.authorization || '').replace('Bearer ', '');
      if (tok !== CFG.benchToken) return json(res, 401, { error: 'bad bench token' });
      const body = await readBody(req);
      const stored = await S.recordBenchRun(body);
      return json(res, 201, { ok: true, stored });
    }
    if (p === '/api/bench/runs') {
      const rows = await S.listBenchRuns(20);
      return json(res, 200, { runs: rows });
    }
    if (p === '/api/transport/events') {
      const r = await q('SELECT room_id, mode, reason, room_size, relays, peers, created_at FROM transport_events ORDER BY id DESC LIMIT 100', []);
      return json(res, 200, { events: r ? r.rows : [] });
    }
    if (p === '/api/stats') {
      const s = roomStats();
      if (!edge) { const row = await S.lastEdge(); if (row) edge = { ok: row.ok, ts: new Date(row.ts).getTime(), rooms: row.rooms, note: row.note, persisted: true }; }
      const hist = await q('SELECT ts,rooms,hosts,viewers,connections,rss_mb,cpu_pct FROM infra_stats ORDER BY ts DESC LIMIT 60', []);
      return json(res, 200, { live: s, history: hist ? hist.rows : [], edge: edge || null, edge_age_s: edge ? Math.round((now() - edge.ts) / 1000) : null, limits: { maxRooms: CFG.maxRooms, maxViewersPerRoom: CFG.maxViewersPerRoom, maxPeersPerRoom: CFG.maxPeersPerRoom } });
    }

    if (p.startsWith('/api/auth/')) {
      const body = await readBody(req);
      if (p === '/api/auth/register') {
        if (!body.email || !body.password || !body.display_name) return json(res, 400, { error: 'email, password, display_name required' });
        if (String(body.password).length < 8) return json(res, 400, { error: 'password must be at least 8 characters' });
        const ex = await S.findUserByEmail(body.email);
        if (ex) return json(res, 409, { error: 'email already registered' });
        const { salt, hash } = hashPassword(body.password);
        const u = await S.createUser(body.email, hash, salt, body.display_name);
        return json(res, 201, { user: { id: u.id, email: u.email, display_name: u.display_name }, token: signJWT({ sub: u.id, email: u.email, name: u.display_name, exp: Math.floor(Date.now() / 1000) + 86400 * 7 }) });
      }
      if (p === '/api/auth/login') {
        const u = await S.findUserByEmail(body.email || '');
        if (!u || !u.password_hash || !checkPassword(body.password || '', u.salt, u.password_hash)) return json(res, 401, { error: 'invalid credentials' });
        return json(res, 200, { user: { id: u.id, email: u.email, display_name: u.display_name }, token: signJWT({ sub: u.id, email: u.email, name: u.display_name, exp: Math.floor(Date.now() / 1000) + 86400 * 7 }) });
      }
    }

    if (p === '/api/me') {
      const tok = (req.headers.authorization || '').replace('Bearer ', '');
      const pay = verifyJWT(tok);
      if (!pay) return json(res, 401, { error: 'invalid or expired token' });
      return json(res, 200, { user: pay });
    }

    if (p === '/api/rooms' && req.method === 'POST') {
      const tok = (req.headers.authorization || '').replace('Bearer ', '');
      const pay = verifyJWT(tok);
      if (!pay) return json(res, 401, { error: 'auth required' });
      if (rooms.size >= CFG.maxRooms) return json(res, 503, { error: 'server at room capacity', limit: CFG.maxRooms });
      const body = await readBody(req);
      const hostToken = rid(24);
      const room = newRoom({ title: body.title, privacy: body.privacy, password: body.password, hostToken, owner_user_id: pay.sub, maxViewers: +(body.maxViewers || CFG.maxViewersPerRoom), maxPeers: +(body.maxPeers || CFG.maxPeersPerRoom) });
      rooms.set(room.id, room);
      await S.createRoom(room);
      return json(res, 201, { room: { id: room.id, title: room.title, privacy: room.privacy, maxViewers: room.maxViewers, maxPeers: room.maxPeers, createdAt: room.createdAt }, hostToken });
    }
    if (p === '/api/rooms' && req.method === 'GET') {
      const list = await S.listRooms(50);
      const live = liveRooms().map((r) => ({ id: r.id, title: r.title, privacy: r.privacy, maxViewers: r.maxViewers, maxPeers: r.maxPeers, viewers: [...r.peers.values()].filter((x) => x.role === 'viewer').length, hosts: [...r.peers.values()].filter((x) => x.role === 'host').length }));
      return json(res, 200, { rooms: live, persisted: list });
    }

    const m = p.match(/^\/api\/rooms\/([A-Za-z0-9_-]+)(\/[a-z]+)?$/);
    if (m) {
      const room = rooms.get(m[1]);
      const dbRoom = room || await S.getRoom(m[1]);
      if (!dbRoom) return json(res, 404, { error: 'room not found' });
      const action = m[2] || '';
      if (action === '' && req.method === 'GET') {
        const parts = await S.listParticipants(m[1]);
        return json(res, 200, { room: { id: dbRoom.id, title: dbRoom.title, privacy: dbRoom.privacy, maxViewers: dbRoom.maxViewers, maxPeers: dbRoom.maxPeers, status: dbRoom.status }, participants: parts, live: room ? [...room.peers.values()].map((x) => ({ peerId: x.peerId, name: x.name, role: x.role })) : [] });
      }
      if (action === '/chat') {
        const c = await S.recentChat(m[1], 50);
        return json(res, 200, { chat: c });
      }
      if (action === '/end' && req.method === 'POST') {
        const body = await readBody(req);
        const bodyTok = body.hostToken;
        if (room && bodyTok !== room.hostToken) return json(res, 403, { error: 'host token required' });
        if (room) { for (const peer of room.peers.values()) { try { peer.ws.send(JSON.stringify({ t: 'room-ended' })); peer.ws.close(); } catch {} } rooms.delete(room.id); }
        await S.endRoom(m[1]);
        await S.logModeration({ room_id: m[1], action: 'room_ended' });
        return json(res, 200, { ok: true });
      }
      if (action === '/moderate' && req.method === 'POST') {
        const body = await readBody(req);
        if (room && body.hostToken !== room.hostToken) return json(res, 403, { error: 'host token required' });
        const target = body.peerId;
        const peer = room ? room.peers.get(target) : null;
        if (peer) {
          if (body.action === 'kick') { try { peer.ws.send(JSON.stringify({ t: 'kicked', reason: body.reason || 'moderation' })); peer.ws.close(); } catch {} }
          if (body.action === 'mute') { try { peer.ws.send(JSON.stringify({ t: 'muted' })); } catch {} }
        }
        await S.logModeration({ room_id: m[1], action: body.action || 'unknown', target_peer_id: target, detail: body.reason || null });
        return json(res, 200, { ok: true, acted: !!peer });
      }
      if (action === '/recording' && req.method === 'POST') {
        const body = await readBody(req);
        if (room && body.hostToken !== room.hostToken) return json(res, 403, { error: 'host token required' });
        if (!body.data) return json(res, 400, { error: 'data required (base64)' });
        const buf = Buffer.from(body.data, 'base64');
        const out = await b2Upload('room-' + m[1] + '-' + Date.now() + '.webm', buf);
        if (!out) return json(res, 503, { error: 'object storage unavailable' });
        return json(res, 201, out);
      }
    }

    // static
    let file = p === '/' ? '/index.html' : p;
    const fp = path.join(PUBLIC, path.normalize(file).replace(/^([.]{2}[\/])+/, ''));
    if (fp.startsWith(PUBLIC) && fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const ext = path.extname(fp);
      res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return fs.createReadStream(fp).pipe(res);
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[http]', e);
    return json(res, 500, { error: String(e.message || e) });
  }
});

/* ---------- signaling ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024, perMessageDeflate: false });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const roomId = url.searchParams.get('room');
  const token = url.searchParams.get('token');
  const name = (url.searchParams.get('name') || 'guest').slice(0, 40);
  const role = url.searchParams.get('role') === 'host' ? 'host' : 'viewer';
  let peerId = rid(8);
  const room = rooms.get(roomId);
  if (!room || room.status !== 'live') { ws.send(JSON.stringify({ t: 'error', error: 'room_not_found' })); return ws.close(); }
  if (role === 'host') {
    if (token !== room.hostToken) { ws.send(JSON.stringify({ t: 'error', error: 'bad_host_token' })); return ws.close(); }
    const hosts = [...room.peers.values()].filter((x) => x.role === 'host').length;
    if (hosts >= CFG.maxHostsPerRoom) { ws.send(JSON.stringify({ t: 'error', error: 'host_limit' })); return ws.close(); }
  } else {
    if (room.privacy === 'private' && token !== room.password) { ws.send(JSON.stringify({ t: 'error', error: 'bad_password' })); return ws.close(); }
    const viewers = [...room.peers.values()].filter((x) => x.role === 'viewer').length;
    if (viewers >= room.maxViewers) { ws.send(JSON.stringify({ t: 'error', error: 'room_full' })); return ws.close(); }
  }
  if (room.peers.size >= room.maxPeers + CFG.maxHostsPerRoom) { ws.send(JSON.stringify({ t: 'error', error: 'peer_limit' })); return ws.close(); }

  const resumePeer = url.searchParams.get('peer');
  const resumeSession = url.searchParams.get('session');
  let sessionToken = rid(16);
  if (resumePeer && resumeSession && room.peers.has(resumePeer)) {
    const old = room.peers.get(resumePeer);
    if (old.sessionToken === resumeSession) {
      peerId = resumePeer; sessionToken = resumeSession;
      try { old.ws.close(); } catch (e) {}
      console.log('[ws] resumed peer', peerId, 'in room', roomId);
    }
  }
  const peer = { peerId, ws, name, role, sessionToken, joinedAt: now(), lastSeen: now(), net: null };
  if (room.hostCapacity && role === 'viewer') {
    const viewers = [...room.peers.values()].filter((x) => x.role === 'viewer').length;
    if (viewers >= room.hostCapacity) {
      ws.send(JSON.stringify({ t: 'error', error: 'uplimit', capacity: room.hostCapacity }));
      return ws.close();
    }
  }
  room.peers.set(peerId, peer);
  S.upsertParticipant({ room_id: roomId, user_id: null, peer_id: peerId, role, display_name: name, session_token: sessionToken });

  const peers = [...room.peers.values()].filter((x) => x.peerId !== peerId).map((x) => ({ peerId: x.peerId, name: x.name, role: x.role }));
  const lkTok = livekitToken(room.id, peerId, name, role === 'host');
  // The topology is computed BEFORE the join is confirmed and travels with the
  // handshake, so a client never has to guess who it should connect to.
  const { plan, topology } = computeRoom(room);
  ws.send(JSON.stringify({
    t: 'joined',
    self: { peerId, role, name, sessionToken },
    peers, iceServers: CFG.iceServers,
    room: { id: room.id, maxPeers: room.maxPeers },
    mediaMode: LK_URL ? 'sfu' : 'mesh',
    plan: { mode: plan.mode, reason: plan.reason, maxViewers: plan.maxViewers },
    topology,
    livekitUrl: LK_URL || null,
    livekitToken: lkTok || null
  }));
  broadcast(room, { t: 'peer-joined', peer: { peerId, name, role } }, peerId);
  refreshRoom(room);

  const rawSend = ws.send.bind(ws);
  ws.send = (data, ...rest) => {
    try { wsBytesOut += Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data)); wsMsgsOut++; } catch (e) {}
    return rawSend(data, ...rest);
  };
  ws.on('message', async (raw) => {
    wsBytesIn += raw.length; wsMsgsIn++;
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    peer.lastSeen = now();
    if (m.t === 'signal' && m.to) {
      const target = room.peers.get(m.to);
      if (target && target.ws.readyState === 1) target.ws.send(JSON.stringify({ t: 'signal', from: peerId, data: m.data }));
    } else if (m.t === 'chat' && typeof m.text === 'string') {
      const body = m.text.slice(0, 500);
      const msg = await S.addChat({ room_id: roomId, peer_id: peerId, display_name: name, body });
      broadcast(room, { t: 'chat', msg });
    } else if (m.t === 'host' && role === 'host') {
      broadcast(room, { t: 'host', data: m.data }, peerId);
    } else if (m.t === 'net') {
      peer.net = { up: +(m.up || 0), down: +(m.down || 0), rtt: +(m.rtt || 0) };
      // Relay demotion is measurement based: a peer that published and turned out to
      // be too slow is removed from the relay pool and another viewer is promoted.
      if (role === 'viewer') {
        room.demoted = room.demoted || new Set();
        const hostUp = Math.max(0, ...[...room.peers.values()]
          .filter((p) => p.role === 'host')
          .map((p) => (p.net && p.net.up) || 0));
        const floor = hostUp > 0 ? hostUp * 0.25 : CFG.relayMinUplinkMbps;
        if (peer.net.up > 0.05 && peer.net.up < floor) room.demoted.add(peerId);
        else if (peer.net.up >= floor) room.demoted.delete(peerId);
      }
      clearTimeout(room.netTimer);
      room.netTimer = setTimeout(() => refreshRoom(room), 800);
      // Uplink admission control is opt-in: a host that measured 0 Mbps (nothing sent yet)
      // must never be treated as a 1-viewer host. The host enables it explicitly.
      if (peer.role === 'host' && peer.net.enforce && peer.net.up > 0.5) {
        const cap = Math.max(CFG.uplinkFloor, Math.min(CFG.maxPeersPerRoom, Math.floor(peer.net.up / CFG.maxUploadMbps)));
        room.hostCapacity = Math.max(room.hostCapacity || 0, cap);
      }
      for (const hp of room.peers.values()) {
        if (hp.role === 'host' && hp.ws.readyState === 1) {
          try { hp.ws.send(JSON.stringify({ t: 'net', peerId, net: peer.net })); } catch (e) {}
        }
      }
    } else if (m.t === 'ping') {
      ws.send(JSON.stringify({ t: 'pong', ts: now() }));
    } else if (m.t === 'bye') {
      ws.close();
    }
  });
  ws.on('close', async () => {
    const cur = room.peers.get(peerId);
    if (!cur || cur.ws === ws) {
      room.peers.delete(peerId);
      if (room.demoted) room.demoted.delete(peerId);
      await S.removeParticipant(roomId, peerId);
      broadcast(room, { t: 'peer-left', peerId });
      refreshRoom(room);
    }
  });
  ws.on('error', () => {});
});

function broadcast(room, obj, exceptPeer) {
  const raw = JSON.stringify(obj);
  for (const p of room.peers.values()) {
    if (p.peerId === exceptPeer) continue;
    if (p.ws.readyState === 1) { try { p.ws.send(raw); } catch {} }
  }
}

/* ---------- background workers ---------- */
setInterval(() => {
  const s = roomStats();
  S.recordStats({ rooms: s.rooms, hosts: s.hosts, viewers: s.viewers, connections: s.connections, rss_mb: rssMb(), cpu_pct: cpuPct() });
}, 30000);

setInterval(async () => {
  for (const r of liveRooms()) {
    const nowMs = now();
    for (const p of r.peers.values()) {
      if (nowMs - p.lastSeen > 150000) { try { p.ws.close(); } catch {} r.peers.delete(p.peerId); }
    }
    if (r.peers.size === 0 && nowMs - r.createdAt > CFG.roomEmptyMs) {
      rooms.delete(r.id);
      await S.endRoom(r.id);
      await S.logModeration({ room_id: r.id, action: 'auto_cleanup' });
    }
  }
}, 30000);

// Self-keepalive: while at least one room has live peers, the instance pings its own
// public URL every 5 minutes. That inbound HTTP request is what resets Render's 15-minute
// idle timer, so a broadcast can run for hours at any hour of the day. When nobody is
// streaming the keepalive stops, the instance sleeps, and the shared free hours are saved.
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://auren-media.onrender.com';
setInterval(async () => {
  let active = 0, peers = 0;
  for (const r of rooms.values()) { if (r.peers.size > 0) { active++; peers += r.peers.size; } }
  if (!active) return;
  try {
    const res = await fetch(PUBLIC_URL + '/api/ping', { headers: { 'user-agent': 'auren-selfkeep/1.0' } });
    if (!res.ok) console.error('[selfkeep] ping failed', res.status);
  } catch (e) { console.error('[selfkeep]', String(e).slice(0, 80)); }
}, 5 * 60 * 1000);

const heartbeat = setInterval(() => {
  for (const r of rooms.values()) for (const p of r.peers.values()) {
    if (p.ws.readyState === 1) { try { p.ws.send(JSON.stringify({ t: 'ping', ts: now() })); } catch {} }
  }
}, 60000);

initDb(CFG.db);
migrate().catch((e) => console.error('[migrate]', e.message));

// UDP capability probe: bind a real UDP socket on the service port and echo whatever
// arrives. If Render does not forward UDP, nothing will ever answer this socket.
// The result is exposed on /api/udp-probe so the answer can be read from outside.
let udpProbe = null;
try {
  const dgram = await import('node:dgram');
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    udpProbe.last = { ts: Date.now(), from: rinfo.address + ':' + rinfo.port, bytes: msg.length };
    try { sock.send(Buffer.from('auren-udp-ok'), rinfo.port, rinfo.address); } catch (e) {}
  });
  sock.on('error', (e) => { udpProbe = { bound: false, error: String(e.message).slice(0, 80) }; });
  sock.bind(CFG.port, '0.0.0.0', () => {
    udpProbe = udpProbe || {};
    udpProbe.bound = true; udpProbe.port = CFG.port; udpProbe.last = null;
    console.log('[udp] probe socket bound on', CFG.port);
  });
} catch (e) { udpProbe = { bound: false, error: String(e.message).slice(0, 80) }; }

server.listen(CFG.port, '0.0.0.0', () => {
  console.log('[auren] listening on', CFG.port, '| db:', CFG.db ? 'configured' : 'memory mode', '| rooms:', rooms.size);
});

process.on('SIGTERM', () => { clearInterval(heartbeat); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); });
