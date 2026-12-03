/* Measures how long a live WebRTC session can stay open with NO HTTP traffic.
   If Render's spin-down timer counts only inbound HTTP requests, an open
   WebSocket will be killed at ~15 minutes even though the stream is active. */
import { WebSocket } from 'ws';
import fs from 'node:fs';
const B = 'https://auren-media.onrender.com';
const MINUTES = +(process.argv[2] || 26);

const api = async (p, m, b, t) => (await fetch(B + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined })).json();
const reg = await api('/api/auth/register', 'POST', { email: 'dur_' + Date.now() + '@a.local', password: 'auren-duration-pw', display_name: 'dur' });
const room = await api('/api/rooms', 'POST', { title: 'duration' }, reg.token);
console.log('room', room.room.id, '- opening websocket, then NO further HTTP requests for', MINUTES, 'minutes');

const ws = new WebSocket('wss://auren-media.onrender.com/ws?room=' + room.room.id + '&token=guest&name=holder&role=viewer');
const t0 = Date.now();
const log = [];
ws.on('message', (d) => {
  const m = JSON.parse(d.toString());
  if (m.t === 'ping') { try { ws.send(JSON.stringify({ t: 'pong' })); } catch (e) {} }
  if (m.t === 'joined') log.push({ event: 'joined', at_min: +((Date.now() - t0) / 60000).toFixed(2) });
});
ws.on('close', (code, reason) => {
  const mins = +((Date.now() - t0) / 60000).toFixed(2);
  log.push({ event: 'closed', at_min: mins, code, reason: reason.toString().slice(0, 120) });
  console.log('SOCKET CLOSED after', mins, 'min | code', code, '|', reason.toString().slice(0, 120));
  fs.writeFileSync('docs/ws-duration-result.json', JSON.stringify({ outcome: 'closed', minutes: mins, code, log }, null, 2));
  process.exit(0);
});
ws.on('error', (e) => {
  const mins = +((Date.now() - t0) / 60000).toFixed(2);
  log.push({ event: 'error', at_min: mins, error: String(e).slice(0, 160) });
  console.log('SOCKET ERROR after', mins, 'min:', String(e).slice(0, 160));
  fs.writeFileSync('docs/ws-duration-result.json', JSON.stringify({ outcome: 'error', minutes: mins, log }, null, 2));
  process.exit(0);
});
setInterval(() => {
  const mins = +((Date.now() - t0) / 60000).toFixed(2);
  log.push({ event: 'alive', at_min: mins });
  console.log('alive at', mins, 'min | readyState', ws.readyState);
  fs.writeFileSync('docs/ws-duration-result.json', JSON.stringify({ outcome: mins >= MINUTES ? 'survived' : 'running', minutes: mins, log }, null, 2));
}, 60000);
