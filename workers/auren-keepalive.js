/* Auren Media edge keepalive - the free-tier workaround.
 *
 * Render free instances sleep after 15 idle minutes, and the 750 free instance-hours are
 * shared across the whole workspace (3 free services here). Keeping this service alive 24/7
 * would cost 720 of those 750 hours and starve the other services.
 *
 * Strategy:
 *   - inside the always-on window (07:00-23:00 Europe/Moscow by default) ping every 10 min,
 *     which resets Render's sleep timer and also keeps Neon awake;
 *   - outside the window, ping only if there was real user traffic in the last IDLE_MINUTES,
 *     otherwise let the instance sleep and wake on demand.
 *
 * Set ALWAYS_ON_UTC_START / ALWAYS_ON_UTC_END as "HH:MM" UTC hours, and TZ_OFFSET_MIN for
 * a different local timezone. Edit through the Cloudflare API, no redeploy needed for timing.
 */
const TARGET = 'https://auren-media.onrender.com';
const TZ_OFFSET_MIN = -180;          // Europe/Moscow = UTC+3 -> -180 minutes
const ALWAYS_ON_UTC_START = 4;        // 07:00 MSK
const ALWAYS_ON_UTC_END = 20;         // 23:00 MSK
const IDLE_MINUTES = 30;
const STATE_KEY = 'auren_keepalive_state';

function localHour() {
  const d = new Date(Date.now() + TZ_OFFSET_MIN * 60000);
  return d.getUTCHours();
}
function inWindow() {
  const h = localHour();
  return ALWAYS_ON_UTC_START <= ALWAYS_ON_UTC_END ? (h >= ALWAYS_ON_UTC_START && h < ALWAYS_ON_UTC_END) : (h >= ALWAYS_ON_UTC_START || h < ALWAYS_ON_UTC_END);
}

async function jget(url) {
  const t0 = Date.now();
  const res = await fetch(url, { headers: { 'user-agent': 'auren-keepalive/1.0' } });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, ms: Date.now() - t0, status: res.status, body };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/status') {
      const last = await env.STATE.get(STATE_KEY);
      return new Response(last || JSON.stringify({ note: 'no heartbeat yet' }), {
        headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }
      });
    }
    const forced = url.searchParams.get('force') === '1';
    const st = await jget(TARGET + '/api/status-lite');
    const idle = st.body && st.body.idle_s != null ? st.body.idle_s : 999999;
    const decision = forced || inWindow() || idle < IDLE_MINUTES * 60 ? 'ping' : 'sleep';
    let result = { ts: Date.now(), decision, local_hour: localHour(), idle_s: idle };
    if (decision === 'ping') {
      const k = await jget(TARGET + '/api/keepalive');
      result.ping = k;
      try {
        await fetch(TARGET + '/api/edge-status', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: k.ok, rooms: (k.body && k.body.rooms) || 0, note: 'cf-worker' })
        });
      } catch (e) { /* app asleep; next tick retries */ }
    }
    const payload = JSON.stringify(result);
    await env.STATE.put(STATE_KEY, payload, { expirationTtl: 86400 });
    return new Response(payload, { headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
  },

  async scheduled(event, env) {
    const st = await jget(TARGET + '/api/status-lite').catch(() => null);
    const idle = st && st.body && st.body.idle_s != null ? st.body.idle_s : 999999;
    const decision = inWindow() || idle < IDLE_MINUTES * 60 ? 'ping' : 'sleep';
    let result = { ts: Date.now(), decision, local_hour: localHour(), idle_s: idle };
    if (decision === 'ping') {
      const k = await jget(TARGET + '/api/keepalive');
      result.ping = k;
      try {
        await fetch(TARGET + '/api/edge-status', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: k.ok, rooms: (k.body && k.body.rooms) || 0, note: 'cf-worker' })
        });
      } catch (e) {}
    }
    await env.STATE.put(STATE_KEY, JSON.stringify(result), { expirationTtl: 86400 });
  }
};
