/* Auren Media load test.
   Modes:
     node test/load.js --url https://host --clients 200 --rooms 10   (signaling capacity)
     node test/load.js --url https://host --media --viewers 5       (real WebRTC media path)
   Output: JSON report printed and written to docs/loadtest-report.json */
import { WebSocket } from 'ws';
import fs from 'node:fs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : d; };
const has = (k) => process.argv.includes('--' + k);
const BASE = arg('url', 'http://127.0.0.1:10000');
const WSB = BASE.replace(/^http/, 'ws');
const CLIENTS = +(arg('clients', 100));
const ROOMS = +(arg('rooms', 5));
const MEDIA = has('media');
const VIEWERS = +(arg('viewers', 4));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, method = 'GET', body, token) {
  const res = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return res.json().catch(() => ({}));
}
async function metrics() { try { return await api('/metrics'); } catch { return null; } }

async function signalingTest() {
  const email = 'load_' + Date.now() + '@auren.local';
  const reg = await api('/api/auth/register', 'POST', { email, password: 'auren-load-pw', display_name: 'load' });
  const token = reg.token;
  const roomIds = [];
  for (let i = 0; i < ROOMS; i++) {
    const r = await api('/api/rooms', 'POST', { title: 'load room ' + i, maxViewers: 500, maxPeers: 6 }, token);
    if (r.room) roomIds.push({ id: r.room.id, hostToken: r.hostToken });
  }
  console.log('created rooms:', roomIds.length);

  const results = [];
  const clients = [];
  const perRoom = Math.ceil(CLIENTS / Math.max(1, roomIds.length));
  const t0 = Date.now();
  let connected = 0, joined = 0, rejected = 0;
  for (let i = 0; i < CLIENTS; i++) {
    const room = roomIds[i % roomIds.length];
    const p = new Promise((resolve) => {
      const ws = new WebSocket(WSB + '/ws?room=' + room.id + '&token=guest&name=v' + i + '&role=viewer');
      let done = false;
      const finish = (kind, extra) => { if (!done) { done = true; results.push({ kind, ms: Date.now() - t0, ...extra }); try { ws.close(); } catch {} resolve(); } };
      ws.on('open', () => { connected++; });
      ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.t === 'joined') { joined++; finish('joined', { peerId: m.self.peerId }); } else if (m.t === 'error') { rejected++; finish('rejected', { error: m.error }); } });
      ws.on('error', () => finish('error', {}));
      setTimeout(() => finish('timeout', {}), 20000);
    });
    clients.push(p);
  }
  await Promise.all(clients.filter((c) => c && c.then));
  const t1 = Date.now();
  const m = await metrics();
  const byKind = {};
  results.forEach((r) => { byKind[r.kind] = (byKind[r.kind] || 0) + 1; });
  return {
    mode: 'signaling', clients_requested: CLIENTS, rooms: roomIds.length,
    joined, rejected, errors: byKind.error || 0, timeouts: byKind.timeout || 0,
    wall_ms: t1 - t0, connect_rate_pct: +(100 * joined / CLIENTS).toFixed(1),
    server_metrics: m, per_room_clients: perRoom
  };
}

async function mediaTest() {
  let chromium;
  try { ({ chromium } = await import('playwright')); }
  catch {
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    ({ chromium } = req('/usr/local/lib/node_modules/playwright'));
  }
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox'] });
  const email = 'media_' + Date.now() + '@auren.local';
  const reg = await api('/api/auth/register', 'POST', { email, password: 'auren-media-pw', display_name: 'media' });
  const room = await api('/api/rooms', 'POST', { title: 'media room', maxViewers: 50, maxPeers: 6 }, reg.token);
  const rid = room.room.id, hostToken = room.hostToken;
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const host = await ctx.newPage();
  await host.goto(BASE + '/?room=' + rid + '&token=' + hostToken + '&role=host&name=hostbot');
  await wait(3000);
  const viewers = [];
  for (let i = 0; i < VIEWERS; i++) {
    const pg = await ctx.newPage();
    await pg.goto(BASE + '/?room=' + rid + '&token=guest&role=viewer&name=v' + i);
    viewers.push(pg);
  }
  await wait(12000);
  const stats = await host.evaluate(async () => {
    const out = { peers: 0, connected: 0, rtt: 0, kbps: 0 };
    if (typeof state === 'undefined') return out;
    out.peers = state.peers.size;
    for (const pc of state.pcs.values()) { if (pc.connectionState === 'connected') out.connected++; }
    return out;
  });
  const m = await metrics();
  await browser.close();
  return { mode: 'media', room: rid, viewers_requested: VIEWERS, host_peers: stats.peers, peer_connections_connected: stats.connected, server_metrics: m };
}

const report = { ts: new Date().toISOString(), target: BASE };
report.result = MEDIA ? await mediaTest() : await signalingTest();
fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/loadtest-report.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
