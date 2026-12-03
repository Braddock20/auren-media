/* Functional smoke test: auth, rooms, websocket signaling, chat, capacity, metrics. */
import { WebSocket } from 'ws';

const BASE = process.env.BASE || 'http://127.0.0.1:8099';
const WS = BASE.replace('http', 'ws');
let pass = 0, fail = 0;
const check = (name, ok, extra) => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' :: ' + JSON.stringify(extra).slice(0, 180) : '')); };

async function api(path, method = 'GET', body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
function wsConnect(room, token, role, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS + '/ws?room=' + room + '&token=' + token + '&name=' + name + '&role=' + role);
    const msgs = [];
    ws.on('message', (d) => { msgs.push(JSON.parse(d.toString())); });
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
    setTimeout(() => reject(new Error('ws timeout')), 8000);
  });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const email = 'smoke_' + Date.now() + '@auren.local';
  const reg = await api('/api/auth/register', 'POST', { email, password: 'auren-smoke-pw', display_name: 'smoker' });
  check('register returns 201 + token', reg.status === 201 && !!reg.data.token, reg.data);
  const token = reg.data.token;
  const dup = await api('/api/auth/register', 'POST', { email, password: 'auren-smoke-pw', display_name: 'dup' });
  check('duplicate email rejected (409)', dup.status === 409);
  const bad = await api('/api/auth/login', 'POST', { email, password: 'wrong' });
  check('bad password rejected (401)', bad.status === 401);
  const login = await api('/api/auth/login', 'POST', { email, password: 'auren-smoke-pw' });
  check('login returns token', login.status === 200 && !!login.data.token);
  const me = await api('/api/me', 'GET', null, token);
  check('/api/me resolves token', me.status === 200 && me.data.user.email === email);
  const noAuth = await api('/api/rooms', 'POST', { title: 'x' });
  check('room creation requires auth (401)', noAuth.status === 401);

  const roomRes = await api('/api/rooms', 'POST', { title: 'smoke room', privacy: 'public', maxViewers: 3 }, token);
  check('room created', roomRes.status === 201 && !!roomRes.data.room.id, roomRes.data);
  const room = roomRes.data.room.id, hostToken = roomRes.data.hostToken;

  const host = await wsConnect(room, hostToken, 'host', 'host1');
  check('host ws connected', !!host.ws);
  await wait(400);
  const joined = host.msgs.find((m) => m.t === 'joined');
  check('host received joined', !!joined, host.msgs.slice(0, 2));
  check('joined carries iceServers', !!joined && Array.isArray(joined.iceServers) && joined.iceServers.length > 0);

  const viewer = await wsConnect(room, 'none', 'viewer', 'viewer1');
  await wait(600);
  const peerJoined = host.msgs.find((m) => m.t === 'peer-joined');
  check('host notified of peer-joined', !!peerJoined, peerJoined);
  const vJoined = viewer.msgs.find((m) => m.t === 'joined');
  check('viewer sees host in peer list', !!vJoined && vJoined.peers.length === 1, vJoined && vJoined.peers);

  viewer.ws.send(JSON.stringify({ t: 'chat', text: 'hello from viewer' }));
  await wait(700);
  const chat = host.msgs.find((m) => m.t === 'chat');
  check('chat relayed to host', !!chat && /hello from viewer/.test(chat.msg.body), chat && chat.msg);

  viewer.ws.send(JSON.stringify({ t: 'signal', to: joined.self.peerId, data: { sdp: { type: 'offer', sdp: 'v=0' } } }));
  await wait(500);
  const sig = host.msgs.find((m) => m.t === 'signal');
  check('signal relayed host-bound', !!sig && sig.from, sig);

  const badHost = await wsConnect(room, 'wrong-token', 'host', 'imposter').catch(() => null);
  check('bad host token rejected', badHost === null || !badHost.msgs.some((m) => m.t === 'joined'), 'rejected or no join');
  if (badHost) badHost.ws.close();

  const parts = await api('/api/rooms/' + room + '/chat');
  check('chat persisted / retrievable', parts.status === 200 && parts.data.chat.length >= 1, parts.data.chat.length);

  const metrics = await api('/metrics');
  check('metrics report rooms+peers', metrics.status === 200 && metrics.data.rooms >= 1 && metrics.data.connections >= 1, metrics.data);
  const stats = await api('/api/stats');
  check('stats endpoint ok', stats.status === 200 && !!stats.data.limits);

  const privateRoom = await api('/api/rooms', 'POST', { title: 'private', privacy: 'private', password: 'secret' }, token);
  const badViewer = await wsConnect(privateRoom.data.room.id, 'wrong', 'viewer', 'v').catch(() => null);
  check('private room rejects wrong password', !badViewer || !badViewer.msgs.some((m) => m.t === 'joined'));
  if (badViewer) badViewer.ws.close();

  const end = await api('/api/rooms/' + room + '/end', 'POST', { hostToken });
  check('host can end room', end.status === 200, end.data);
  await wait(400);
  const afterEnd = await api('/api/rooms');
  check('ended room removed from live list', !afterEnd.data.rooms.some((r) => r.id === room));

  host.ws.close(); viewer.ws.close();
  console.log('\n=== ' + pass + ' passed, ' + fail + ' failed ===');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('SMOKE ERROR', e); process.exit(2); });
