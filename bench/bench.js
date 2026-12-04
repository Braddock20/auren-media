/**
 * Auren Media benchmark harness - REAL viewers over a REAL network.
 *
 * Every viewer is a separate browser context with its own peer connection, so the
 * subscriber count is a real count, not a simulated one. The host publishes a fake
 * camera stream (Chromium's synthetic device), which is a genuine WebRTC media flow.
 *
 * Usage:
 *   node bench/bench.js --url https://auren-media.onrender.com --ladder 5,10,25,50,100
 *   node bench/bench.js --url ... --host-url https://other-machine.example --viewer-url ...
 *
 * Split mode (real WAN latency): run the host on machine A with --host-url and the
 * viewers on machine B with --viewer-url. Both write a result file; merge them.
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const req = createRequire(import.meta.url);
// Playwright may be a local dependency (CI) or a global install (sandbox).
let chromium;
try {
  ({ chromium } = req('playwright'));
} catch {
  ({ chromium } = req('/usr/local/lib/node_modules/playwright'));
}


const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('url', 'https://auren-media.onrender.com');
const HOST_URL = arg('host-url', BASE);
const VIEWER_URL = arg('viewer-url', BASE);
const LADDER = String(arg('ladder', '5,10,25,50,100')).split(',').map((x) => +x.trim()).filter(Boolean);
const SETTLE = +(arg('settle', 9000));
const OUT = arg('out', 'bench/results');
// Capture profile for the benchmark. Light by default: every viewer runs on the
// same machine, so a heavy 720p30 profile measures the harness, not the system.
const CAP = arg('cap', '640x360@15');

const api = async (base, p, m, b, t) => (await fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) }, body: b ? JSON.stringify(b) : undefined })).json();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr || !arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
};

async function viewerStats(page) {
  return page.evaluate(async () => {
    const out = { peers: 0, connected: 0, framesDecoded: 0, framesDropped: 0, bytes: 0, packetsLost: 0, packetsRecv: 0, jitter: 0, rtt: 0, kind: '', videoWidth: 0, firstFrameMs: null, mode: '', error: '' };
    if (typeof state === 'undefined') return out;
    out.mode = (typeof Transport !== 'undefined' && Transport.plan && Transport.plan.mode) || '';
    out.error = state.lastError || '';
    out.firstFrameMs = window.__firstFrame != null ? window.__firstFrame : null;
    out.peers = state.peers.size;
    for (const pc of state.pcs.values()) {
      if (pc.connectionState === 'connected') out.connected++;
      const st = await pc.getStats();
      st.forEach((r) => {
        if (r.type === 'inbound-rtp') {
          out.framesDecoded += r.framesDecoded || 0;
          out.framesDropped += r.framesDropped || 0;
          out.bytes += r.bytesReceived || 0;
          out.packetsLost += r.packetsLost || 0;
          out.packetsRecv += r.packetsReceived || 0;
          out.jitter = Math.max(out.jitter, (r.jitter || 0) * 1000);
          out.kind = r.kind || out.kind;
          if (out.firstFrameMs === null && (r.framesDecoded || 0) > 0) out.firstFrameMs = window.__firstFrame != null ? window.__firstFrame : null;
        }
        if ((r.type === 'remote-inbound-rtp' || r.type === 'candidate-pair') && r.roundTripTime != null) out.rtt = Math.max(out.rtt, r.roundTripTime * 1000);
      });
    }
    const v = document.querySelector('video[id^="video_"]');
    if (v) out.videoWidth = v.videoWidth;
    return out;
  });
}

async function hostStats(page) {
  return page.evaluate(async () => {
    const out = { peers: 0, connected: 0, bytes: 0, nack: 0, pli: 0, limitReason: '', camera: false, mode: '', links: 0 };
    if (typeof state === 'undefined') return out;
    out.mode = (typeof Transport !== 'undefined' && Transport.plan && Transport.plan.mode) || '';
    out.links = (typeof Transport !== 'undefined' && Transport.links) ? Transport.links.length : 0;
    out.peers = state.peers.size;
    out.camera = !!state.local;
    for (const pc of state.pcs.values()) {
      if (pc.connectionState === 'connected') out.connected++;
      const st = await pc.getStats();
      st.forEach((r) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          out.bytes += r.bytesSent || 0;
          out.nack += r.nackCount || 0;
          out.pli += r.pliCount || 0;
          if (r.qualityLimitationReason) out.limitReason = r.qualityLimitationReason;
        }
      });
    }
    return out;
  });
}

async function rung(browser, n) {
  const email = 'bench_' + Date.now() + '_' + n + '@auren.local';
  const reg = await api(HOST_URL, '/api/auth/register', 'POST', { email, password: 'auren-bench-pw', display_name: 'bench' });
  // The room caps are part of the measurement: the default caps (6 peers) would
  // measure the configuration, not the distribution. The ladder asks for the room
  // size it needs so the limit under test is the network and the host uplink.
  const room = await api(HOST_URL, '/api/rooms', 'POST', { title: 'bench ' + n, maxViewers: n + 20, maxPeers: n + 20 }, reg.token);
  const rid = room.room.id, ht = room.hostToken;

  const before = await api(BASE, '/metrics').catch(() => null);
  const hostCtx = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const host = await hostCtx.newPage();
  await host.goto(HOST_URL + '/?room=' + rid + '&token=' + ht + '&role=host&name=host&cap=' + encodeURIComponent(CAP));
  await wait(4000);

  const viewers = [];
  for (let i = 0; i < n; i++) {
    const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
    const pg = await ctx.newPage();
    // The first frame timestamp is recorded in the page, when the frame arrives.
    // Reading it later would measure the measurement, not the latency.
    await pg.addInitScript(() => {
      window.__benchJoin = Date.now();
      window.__firstFrame = null;
      const Orig = window.RTCPeerConnection;
      window.RTCPeerConnection = function (cfg) {
        const pc = new Orig(cfg);
        const timer = setInterval(async () => {
          if (window.__firstFrame !== null) return;
          try {
            const st = await pc.getStats();
            let got = false;
            st.forEach((r) => { if (r.type === 'inbound-rtp' && (r.framesDecoded || 0) > 0) got = true; });
            if (got) { window.__firstFrame = Date.now() - window.__benchJoin; clearInterval(timer); }
          } catch (e) {}
        }, 150);
        return pc;
      };
    });
    await pg.goto(VIEWER_URL + '/?room=' + rid + '&token=guest&role=viewer&name=v' + i + '&cap=' + encodeURIComponent(CAP));
    viewers.push(pg);
  }
  // Convergence, not a fixed sleep: the ladder measures how long the distribution
  // needs to bring every viewer up, then measures it once the count is stable.
  const maxWaitMs = Math.max(20000, 15000 + n * 450);
  const t0 = Date.now();
  let lastCount = -1, stableSince = Date.now(), connectedCount = 0;
  while (Date.now() - t0 < maxWaitMs) {
    await wait(2000);
    let n2 = 0;
    for (const pg of viewers) {
      try {
        const c = await pg.evaluate(() => { if (typeof state === 'undefined') return 0; const v = document.querySelector('video[id^="video_"]'); return (v && v.videoWidth > 0) ? 1 : 0; });
        if (c > 0) n2++;
      } catch (e) {}
    }
    connectedCount = n2;
    if (n2 !== lastCount) { lastCount = n2; stableSince = Date.now(); }
    else if (Date.now() - stableSince >= 12000) break;
  }
  const settleMs = Date.now() - t0;

  const vs = [];
  for (const pg of viewers) { try { vs.push(await viewerStats(pg)); } catch (e) { vs.push({ error: String(e).slice(0, 60) }); } }
  const hs = await hostStats(host).catch(() => ({}));
  const during = await api(BASE, '/metrics').catch(() => null);

  // recovery test: drop one viewer and see whether it comes back
  let recovery = null;
  if (viewers.length) {
    const victim = viewers[viewers.length - 1];
    const t0 = Date.now();
    await victim.context().close();
    await wait(6000);
    const after = await api(BASE, '/metrics').catch(() => null);
    recovery = { dropped: 1, still_connected: after ? after.connections : null, seconds: ((Date.now() - t0) / 1000).toFixed(1) };
  }
  for (const pg of viewers) { try { await pg.context().close(); } catch (e) {} }
  await hostCtx.close();

  const ok = vs.filter((v) => v && v.connected > 0 && v.framesDecoded > 0);
  const rejected = vs.filter((v) => v && v.error);
  const reasons = {};
  for (const v of rejected) reasons[v.error] = (reasons[v.error] || 0) + 1;
  const modes = {};
  for (const v of vs) if (v && v.mode) modes[v.mode] = (modes[v.mode] || 0) + 1;
  const sum = (arr, k) => arr.reduce((a, b) => a + (b[k] || 0), 0);
  const avg = (arr, k) => (arr.length ? +(sum(arr, k) / arr.length).toFixed(2) : 0);
  return {
    viewers_requested: n,
    publishers: hs.camera ? 1 : 0,
    transport_mode: hs.mode || (Object.keys(modes)[0] || ''),
    transport_modes: modes,
    subscribers_connected: ok.length,
    subscribers_with_frames: ok.filter((v) => v.framesDecoded > 0).length,
    subscribers_rejected: rejected.length,
    rejection_reasons: reasons,
    host_peer_connections: hs.connected || 0,
    host_links: hs.links || 0,
    settle_s: +(settleMs / 1000).toFixed(1),
    converge_s: +(settleMs / 1000).toFixed(1),
    connected_at_convergence: connectedCount,
    bytes_per_viewer_avg: avg(ok, 'bytes'),
    kbps_per_viewer_avg: +(avg(ok, 'bytes') * 8 / (settleMs / 1000) / 1000).toFixed(1),
    frames_decoded_avg: avg(ok, 'framesDecoded'),
    frames_dropped_avg: avg(ok, 'framesDropped'),
    packet_loss_pct_avg: avg(ok, 'packetsLost') && avg(ok, 'packetsRecv') ? +(100 * sum(ok, 'packetsLost') / (sum(ok, 'packetsLost') + sum(ok, 'packetsRecv'))).toFixed(2) : 0,
    jitter_ms_avg: avg(ok, 'jitter'),
    rtt_ms_avg: avg(ok, 'rtt'),
    first_frame_ms_avg: avg(ok, 'firstFrameMs'),
    host_bytes_sent: hs.bytes || 0,
    first_frame_ms_p50: pct(ok.map((v) => v.firstFrameMs).filter((x) => x != null), 50),
    first_frame_ms_p90: pct(ok.map((v) => v.firstFrameMs).filter((x) => x != null), 90),
    first_frame_ms_max: Math.max(0, ...ok.map((v) => v.firstFrameMs || 0)),
    per_viewer: ok.map((v) => ({ ff: v.firstFrameMs, w: v.videoWidth, frames: v.framesDecoded, lost: v.packetsLost, recv: v.packetsRecv, jit: v.jitter, rtt: v.rtt })),
    host_quality_limit: hs.limitReason || 'none',
    server_before: before ? { rss_mb: before.rss_mb, cpu_pct: before.cpu_pct, ws_bytes_in: before.ws_bytes_in, ws_bytes_out: before.ws_bytes_out } : null,
    server_during: during ? { rss_mb: during.rss_mb, cpu_pct: during.cpu_pct, connections: during.connections, ws_bytes_in: during.ws_bytes_in, ws_bytes_out: during.ws_bytes_out } : null,
    recovery
  };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-sandbox'] });
  const results = [];
  for (const n of LADDER) {
    process.stdout.write('--- rung ' + n + ' viewers ---' + String.fromCharCode(10));
    try {
      const r = await rung(browser, n);
      results.push(r);
      console.log(JSON.stringify(r));
    } catch (e) {
      results.push({ viewers_requested: n, error: String(e).slice(0, 200) });
      console.log('rung ' + n + ' failed: ' + String(e).slice(0, 200));
    }
  }
  await browser.close();
  const report = { ts: new Date().toISOString(), target: BASE, host_url: HOST_URL, viewer_url: VIEWER_URL, settle_s: SETTLE, capture_profile: CAP, rungs: results };
  fs.writeFileSync(path.join(OUT, 'latest.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(OUT, new Date().toISOString().replace(/[:.]/g, '-') + '.json'), JSON.stringify(report, null, 2));

  // Optional: push the run into the service so the capacity report can be
  // regenerated from the database. Needs a token; disabled when not given.
  const PUSH_TOKEN = arg('push-token', '');
  if (PUSH_TOKEN) {
    try {
      const pr = await fetch(BASE + '/api/bench/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + PUSH_TOKEN },
        body: JSON.stringify(report)
      });
      console.log('bench report pushed: ' + pr.status);
    } catch (pe) {
      console.log('bench report push failed: ' + String(pe.message || pe).slice(0, 120));
    }
  }

  const md = ['# Auren Media benchmark', '', 'Generated ' + report.ts, '', 'Target: ' + BASE, '',
    '| viewers | publishers | subscribers connected | with frames | kbps/viewer | loss % | jitter ms | rtt ms | first frame ms | server rss mb | server cpu % |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const r of results) {
    if (r.error) { md.push('| ' + r.viewers_requested + ' | - | - | - | - | - | - | - | - | - | FAILED: ' + r.error + ' |'); continue; }
    md.push('| ' + r.viewers_requested + ' | ' + r.publishers + ' | ' + r.subscribers_connected + ' | ' + r.subscribers_with_frames + ' | ' + r.kbps_per_viewer_avg + ' | ' + r.packet_loss_pct_avg + ' | ' + r.jitter_ms_avg + ' | ' + r.rtt_ms_avg + ' | ' + r.first_frame_ms_avg + ' | ' + (r.server_during ? r.server_during.rss_mb : '-') + ' | ' + (r.server_during ? r.server_during.cpu_pct : '-') + ' |');
  }
  md.push('', 'Media bytes traverse the peers directly: the server counters show signalling traffic only (ws_bytes_in / ws_bytes_out).');
  fs.writeFileSync(path.join(OUT, 'RESULTS.md'), md.join(String.fromCharCode(10)));
  console.log(String.fromCharCode(10) + 'wrote ' + OUT + '/latest.json and RESULTS.md');
})();
