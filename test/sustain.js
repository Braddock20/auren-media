/* Sustained load: hold N websocket clients connected for a duration, sampling server metrics. */
import { WebSocket } from 'ws';
import fs from 'node:fs';
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('url', 'http://127.0.0.1:10000');
const WSB = BASE.replace(/^http/, 'ws');
const CLIENTS = +(arg('clients', 200));
const ROOMS = +(arg('rooms', 40));
const HOLD = +(arg('hold', 60));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, method = 'GET', body, token) {
  const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return res.json().catch(() => ({}));
}
const email = 'sustain_' + Date.now() + '@auren.local';
const reg = await api('/api/auth/register', 'POST', { email, password: 'auren-sustain-pw', display_name: 'sustain' });
const roomIds = [];
const CHUNK = 25;
for (let i = 0; i < ROOMS; i += CHUNK) {
  const batch = await Promise.all(Array.from({ length: Math.min(CHUNK, ROOMS - i) }, (_, k) =>
    api('/api/rooms', 'POST', { title: 'sustain ' + (i + k), maxViewers: 500 }, reg.token)));
  batch.forEach((r) => { if (r.room) roomIds.push(r.room.id); });
}
let joined = 0, closed = 0, errors = 0;
const sockets = [];
for (let i = 0; i < CLIENTS; i++) {
  const room = roomIds[i % roomIds.length];
  const ws = new WebSocket(WSB + '/ws?room=' + room + '&token=guest&name=s' + i + '&role=viewer');
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'joined') joined++; else if (m.t === 'error') errors++; });
  ws.on('close', () => closed++);
  ws.on('error', () => errors++);
  sockets.push(ws);
}
const samples = [];
const t0 = Date.now();
for (let s = 0; s < HOLD; s += 5) {
  await wait(5000);
  const m = await api('/metrics').catch(() => null);
  if (m) samples.push({ t: s, conns: m.connections, rooms: m.rooms, rss_mb: m.rss_mb, cpu_pct: m.cpu_pct });
  process.stdout.write('  t=' + (s + 5) + 's conns=' + (m ? m.connections : '?') + ' rss=' + (m ? m.rss_mb : '?') + ' cpu=' + (m ? m.cpu_pct : '?') + '\n');
}
const final = await api('/metrics').catch(() => null);
const out = {
  ts: new Date().toISOString(), target: BASE, clients_requested: CLIENTS, rooms: ROOMS, hold_seconds: HOLD,
  joined, errors, closed_early: closed,
  final_server: final, samples,
  peak_connections: Math.max(...samples.map((x) => x.conns || 0)),
  peak_rss_mb: Math.max(...samples.map((x) => x.rss_mb || 0)),
  peak_cpu_pct: Math.max(...samples.map((x) => x.cpu_pct || 0)),
  wall_ms: Date.now() - t0
};
fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/sustain-report.json', JSON.stringify(out, null, 2));
console.log('\nSUMMARY ' + JSON.stringify({ joined, errors, closed_early: closed, peak_connections: out.peak_connections, peak_rss_mb: out.peak_rss_mb, peak_cpu_pct: out.peak_cpu_pct, hold_seconds: HOLD }));
for (const s of sockets) { try { s.close(); } catch (e) {} }
process.exit(0);
