/* Failure-path check: the host's camera is denied -> does the viewer see WHY it is blank? */
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const { chromium } = req('/usr/local/lib/node_modules/playwright');
const BASE = process.argv[2] || 'https://auren-media.onrender.com';
const api = async (p, m, b, t) => (await fetch(BASE + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined })).json();
const reg = await api('/api/auth/register', 'POST', { email: 'mf_' + Date.now() + '@a.local', password: 'auren-mf-pw', display_name: 'mf' });
const room = await api('/api/rooms', 'POST', { title: 'failure path' }, reg.token);
const rid = room.room.id, ht = room.hostToken;

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--no-sandbox'] });
// host context: camera explicitly denied
const hostCtx = await browser.newContext({ permissions: [] });
await hostCtx.grantPermissions([]);
const host = await hostCtx.newPage();
await host.goto(BASE + '/?room=' + rid + '&token=' + ht + '&role=host&name=host');
await new Promise(r => setTimeout(r, 6000));
const hostInfo = await host.evaluate(() => ({
  banner: document.getElementById('banner') ? document.getElementById('banner').textContent : null,
  bannerVisible: document.getElementById('banner') ? document.getElementById('banner').style.display : null,
  hasLocal: typeof state !== 'undefined' ? !!state.local : null,
  status: document.getElementById('status').textContent
}));
console.log('HOST (camera denied):', JSON.stringify(hostInfo));

const vctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
const viewer = await vctx.newPage();
await viewer.goto(BASE + '/?room=' + rid + '&token=guest&role=viewer&name=viewer1');
await new Promise(r => setTimeout(r, 10000));
const viewInfo = await viewer.evaluate(() => ({
  banner: document.getElementById('banner') ? document.getElementById('banner').textContent : null,
  overlays: [...document.querySelectorAll('.ov')].map(o => o.textContent),
  videos: [...document.querySelectorAll('video')].map(v => ({ id: v.id, w: v.videoWidth, hasStream: !!v.srcObject }))
}));
console.log('VIEWER (host has no camera):', JSON.stringify(viewInfo, null, 1));
await browser.close();
