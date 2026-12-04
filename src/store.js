import { q } from './db.js';

const mem = { users: new Map(), rooms: new Map(), participants: new Map(), chat: [] };
export const memState = mem;

export async function createUser(email, hash, salt, name) {
  const r = await q('INSERT INTO users(email,password_hash,salt,display_name) VALUES($1,$2,$3,$4) RETURNING id,email,display_name,role', [email, hash, salt, name]);
  if (r) return r.rows[0];
  const u = { id: 'u' + Date.now(), email, password_hash: hash, salt, display_name: name, role: 'viewer' };
  mem.users.set(u.id, u); return u;
}
export async function findUserByEmail(email) {
  const r = await q('SELECT * FROM users WHERE email=$1', [email]);
  if (r && r.rows.length) return r.rows[0];
  for (const u of mem.users.values()) if (u.email === email) return u;
  return null;
}
export async function createRoom(room) {
  const r = await q('INSERT INTO rooms(id,title,owner_user_id,privacy,password,host_token,max_viewers,max_peers) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
    [room.id, room.title, room.owner_user_id || null, room.privacy, room.password || null, room.host_token, room.max_viewers, room.max_peers]);
  if (r) return r.rows[0];
  mem.rooms.set(room.id, room); return room;
}
export async function getRoom(id) {
  const r = await q('SELECT * FROM rooms WHERE id=$1', [id]);
  if (r && r.rows.length) return r.rows[0];
  return mem.rooms.get(id) || null;
}
export async function listRooms(limit = 50) {
  const r = await q('SELECT id,title,privacy,max_viewers,max_peers,status,created_at FROM rooms WHERE status=$1 ORDER BY created_at DESC LIMIT $2', ['live', limit]);
  if (r) return r.rows;
  // Memory fallback: never return the live room object itself, it holds sockets and
  // timers and cannot be serialised.
  return [...mem.rooms.values()].slice(0, limit).map((room) => ({
    id: room.id, title: room.title, privacy: room.privacy,
    max_viewers: room.maxViewers, max_peers: room.maxPeers,
    status: room.status, created_at: new Date(room.createdAt || Date.now())
  }));
}
export async function endRoom(id) {
  const r = await q('UPDATE rooms SET status=$2, ended_at=now() WHERE id=$1', [id, 'ended']);
  if (r) return r.rows[0];
  const rm = mem.rooms.get(id); if (rm) { rm.status = 'ended'; rm.ended_at = new Date(); }
  return rm || null;
}
export async function upsertParticipant(p) {
  const r = await q('INSERT INTO participants(room_id,user_id,peer_id,role,display_name,session_token) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(room_id,peer_id) DO UPDATE SET last_seen=now() RETURNING *',
    [p.room_id, p.user_id || null, p.peer_id, p.role, p.display_name, p.session_token]);
  if (r) return r.rows[0];
  mem.participants.set(p.room_id + ':' + p.peer_id, p); return p;
}
export async function touchParticipant(roomId, peerId) {
  const r = await q('UPDATE participants SET last_seen=now() WHERE room_id=$1 AND peer_id=$2', [roomId, peerId]);
  if (r) return true;
  const p = mem.participants.get(roomId + ':' + peerId); if (p) p.last_seen = new Date();
  return true;
}
export async function removeParticipant(roomId, peerId) {
  const r = await q('DELETE FROM participants WHERE room_id=$1 AND peer_id=$2', [roomId, peerId]);
  if (r) return true;
  mem.participants.delete(roomId + ':' + peerId); return true;
}
export async function listParticipants(roomId) {
  const r = await q('SELECT peer_id,role,display_name,joined_at,last_seen FROM participants WHERE room_id=$1 AND last_seen > now() - interval \'90 seconds\'', [roomId]);
  if (r) return r.rows;
  return [...mem.participants.values()].filter((p) => p.room_id === roomId);
}
export async function addChat(msg) {
  const r = await q('INSERT INTO chat_messages(room_id,user_id,peer_id,display_name,body) VALUES($1,$2,$3,$4,$5) RETURNING id,room_id,display_name,body,created_at',
    [msg.room_id, msg.user_id || null, msg.peer_id, msg.display_name, msg.body]);
  if (r) return r.rows[0];
  const m = { ...msg, id: 'c' + Date.now(), created_at: new Date() };
  mem.chat.push(m); return m;
}
export async function recentChat(roomId, limit = 50) {
  const r = await q('SELECT id,display_name,body,created_at FROM chat_messages WHERE room_id=$1 ORDER BY created_at DESC LIMIT $2', [roomId, limit]);
  if (r) return r.rows.reverse();
  return mem.chat.filter((c) => c.room_id === roomId).slice(-limit);
}
export async function logModeration(row) {
  const r = await q('INSERT INTO moderation_log(room_id,actor_user_id,action,target_peer_id,detail) VALUES($1,$2,$3,$4,$5)', [row.room_id || null, row.actor_user_id || null, row.action, row.target_peer_id || null, row.detail || null]);
  if (!r) console.log('[mod]', JSON.stringify(row));
}
export async function recordStats(s) {
  const r = await q('INSERT INTO infra_stats(rooms,hosts,viewers,connections,rss_mb,cpu_pct) VALUES($1,$2,$3,$4,$5,$6)', [s.rooms, s.hosts, s.viewers, s.connections, s.rss_mb, s.cpu_pct]);
  if (!r) console.log('[stats]', JSON.stringify(s));
}
export async function idleRooms(maxIdleMs) {
  const r = await q("SELECT id FROM rooms WHERE status='live' AND created_at < now() - ($1 || ' milliseconds')::interval", [maxIdleMs]);
  if (r) return r.rows.map((x) => x.id);
  return [];
}

export async function recordEdge(e) {
  const r = await q('INSERT INTO edge_heartbeat(ok, rooms, note) VALUES($1,$2,$3)', [!!e.ok, e.rooms || 0, e.note || null]);
  return !!r;
}
export async function lastEdge() {
  const r = await q('SELECT ts, ok, rooms, note FROM edge_heartbeat ORDER BY ts DESC LIMIT 1', []);
  return r && r.rows.length ? r.rows[0] : null;
}

export async function logTransportEvent(e) {
  const r = await q('INSERT INTO transport_events(room_id, mode, reason, room_size, relays, peers) VALUES($1,$2,$3,$4,$5,$6)',
    [e.room_id, e.mode, e.reason || null, e.room_size || 0, e.relays || 0, e.peers || 0]);
  return !!r;
}
export async function recordBenchRun(b) {
  const r = await q('INSERT INTO benchmark_runs(target, settle_s, rungs, payload) VALUES($1,$2,$3,$4)',
    [b.target || null, b.settle_s || 0, (b.rungs || []).length, JSON.stringify(b || {})]);
  return !!r;
}
export async function listBenchRuns(limit = 20) {
  const r = await q('SELECT id, ts, target, settle_s, rungs, payload FROM benchmark_runs ORDER BY ts DESC LIMIT $1', [limit]);
  return r ? r.rows : [];
}

