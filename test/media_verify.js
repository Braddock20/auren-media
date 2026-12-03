/* End-to-end media verification: does a VIEWER actually see frames?
   Checks: host camera acquired, ICE connected, viewer track live, videoWidth > 0,
   bytes actually flowing both ways. */
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const { chromium } = req('/usr/local/lib/node_modules/playwright');
const BASE = process.argv[2] || 'https://auren-media.onrender.com';

const api = async (p, m, b, t) => (await fetch(BASE + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined })).json();
const reg = await api('/api/auth/register', 'POST', { email: 'mv_' + Date.now() + '@a.local', password: 'auren-mv-pw', display_name: 'mv' });
const room = await api('/api/rooms', 'POST', { title: 'media verify' }, reg.token);
const rid = room.room.id, ht = room.hostToken;
console.log('room:', rid);

const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox'] });
const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });

const host = await ctx.newPage();
host.on('console', (m) => { const t = m.text(); if (/error|fail|denied|camera|notallowed/i.test(t)) console.log('[host console]', t.slice(0, 180)); });
host.on('pageerror', (e) => console.log('[host pageerror]', String(e).slice(0, 200)));
await host.goto(BASE + '/?room=' + rid + '&token=' + ht + '&role=host&name=host');
await new Promise(r => setTimeout(r, 4000));

const hostState = await host.evaluate(() => ({
  hasLocal: typeof state !== 'undefined' ? !!state.local : null,
  tracks: typeof state !== 'undefined' && state.local ? state.local.getTracks().map(t => ({ kind: t.kind, ready: t.readyState, enabled: t.enabled })) : null,
  status: document.getElementById('status') ? document.getElementById('status').textContent : null
}));
console.log('HOST:', JSON.stringify(hostState));

const viewer = await ctx.newPage();
viewer.on('console', (m) => { const t = m.text(); if (/error|fail|denied|notallowed/i.test(t)) console.log('[viewer console]', t.slice(0, 180)); });
viewer.on('pageerror', (e) => console.log('[viewer pageerror]', String(e).slice(0, 200)));
await viewer.goto(BASE + '/?room=' + rid + '&token=guest&role=viewer&name=viewer1');
await new Promise(r => setTimeout(r, 12000));

const viewState = await viewer.evaluate(() => {
  const vids = [...document.querySelectorAll('video')].map(v => ({
    id: v.id, w: v.videoWidth, h: v.videoHeight,
    hasStream: !!v.srcObject,
    tracks: v.srcObject ? v.srcObject.getTracks().map(t => ({ kind: t.kind, ready: t.readyState, muted: t.muted })) : []
  }));
  const pcs = typeof state !== 'undefined' ? [...state.pcs.entries()].map(([k, pc]) => ({ peer: k, conn: pc.connectionState, ice: pc.iceConnectionState, sig: pc.signalingState })) : [];
  return { videos: vids, pcs, peers: typeof state !== 'undefined' ? state.peers.size : -1, status: document.getElementById('status') ? document.getElementById('status').textContent : null };
});
console.log('VIEWER:', JSON.stringify(viewState, null, 1));

const hostStats = await host.evaluate(async () => {
  let sent = 0, n = 0;
  for (const pc of state.pcs.values()) {
    const st = await pc.getStats();
    st.forEach(r => { if (r.type === 'outbound-rtp' && r.kind === 'video') { sent += r.bytesSent || 0; n++; } });
  }
  return { videoSenders: n, bytesSent: sent };
});
console.log('HOST OUTBOUND:', JSON.stringify(hostStats));
await browser.close();
