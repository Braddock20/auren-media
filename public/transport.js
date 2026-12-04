/**
 * Transport layer for Auren Media.
 *
 * The application (rooms, identity, chat, moderation) never touches WebRTC directly:
 * it asks the server for a plan and hands the media to whatever transport that plan
 * selected. Four transports exist:
 *
 *   mesh         - browser to browser WebRTC (UDP when the network allows it)
 *   peer-assist  - relay peers re-publish the host stream to their own viewers
 *   sfu          - an external SFU (LiveKit) forwards the media
 *   webtransport - EXPERIMENTAL datagrams over HTTP/3. It is NOT equivalent to UDP:
 *                  it is TCP/QUIC based, head-of-line blocked, and needs an HTTP/3
 *                  server with UDP ingress - which Render does not provide.
 */
const Transport = (() => {
  const api = {
    mode: 'mesh',
    plan: null,
    topology: null,
    links: null,
    relaySource: null,
    sfu: null,
    caps: { webrtc: true, webtransport: typeof navigator !== 'undefined' && !!navigator.webTransport, sfu: false },

    applyPlan(m) {
      api.plan = m.plan || null;
      api.mode = m.mediaMode || 'mesh';
      if (m.mediaMode === 'sfu' && m.livekitToken) api.connectSfu(m);
      if (api.plan) api.report('transport plan: ' + api.plan.mode + ' - ' + api.plan.reason);
    },

    applyTopology(m) {
      api.topology = m.topology || null;
      api.plan = m.plan || api.plan;
      if (!api.topology) { api.links = null; api.accept = null; return; }
      const me = state.self && state.self.peerId;
      const l = api.topology.links && api.topology.links[me];
      const a = api.topology.accept && api.topology.accept[me];
      // The topology is authoritative for both mesh and peer-assist: the server
      // decides who talks to whom, the client never guesses.
      api.links = Array.isArray(l) ? l.slice() : [];
      api.accept = Array.isArray(a) ? a.slice() : [];
      api.reconcile();
    },

    shouldConnect(peerId) {
      if (!api.links) return true;
      if (api.links.indexOf(peerId) !== -1) return true;
      if (api.accept && api.accept.indexOf(peerId) !== -1) return true;
      return false;
    },

    // True when this peer is re-publishing somebody else's stream.
    isRelay() {
      return !!(api.relaySource);
    },

    publishStream() {
      return api.relaySource || state.local;
    },

    setRelaySource(stream) {
      api.relaySource = stream;
      api.report('relay mode: re-publishing the host stream');
    },

    // Close connections that the topology no longer wants, open the new ones.
    reconcile() {
      if (!api.links) return;
      for (const [pid, pc] of state.pcs) {
        if (!api.shouldConnect(pid)) { try { pc.close(); } catch (e) {} state.pcs.delete(pid); }
      }
      for (const pid of api.links) {
        if (!state.pcs.has(pid) && state.peers.has(pid)) {
          if (state.role === 'host' || isRelayFor(pid)) makeOffer(pid);
        }
      }
    },

    report(text) {
      const el = document.getElementById('diag');
      const d = document.getElementById('diagData');
      if (d && el) d.textContent = (d.textContent && d.textContent !== '-' ? d.textContent + String.fromCharCode(10) : '') + text;
    },

    // --- SFU transport (LiveKit) -------------------------------------------------
    async connectSfu(m) {
      try {
        await loadScript('https://unpkg.com/livekit-client@1.5.0/dist/livekit-client.min.js');
        const LK = window.LiveKit;
        const room = new LK.Room({ adaptiveStream: true, dynacast: true });
        await room.connect(m.livekitUrl, m.livekitToken);
        room.on(LK.RoomEvent.TrackSubscribed, (track) => {
          const wrap = document.createElement('div'); wrap.className = 'peer';
          const el = document.createElement('video');
          el.autoplay = true; el.playsInline = true; el.muted = true;
          track.attach(el); wrap.appendChild(el);
          const meta = document.createElement('div'); meta.className = 'meta';
          meta.textContent = 'sfu ' + (track.kind || ''); wrap.appendChild(meta);
          document.getElementById('grid').appendChild(wrap);
        });
        if (state.role === 'host') await room.localParticipant.setCameraEnabled(true).catch(() => {});
        api.sfu = room;
        api.caps.sfu = true;
        api.report('SFU transport connected (media relayed by the SFU)');
      } catch (e) {
        api.mode = 'mesh';
        api.report('SFU unavailable (' + e.message + ') - falling back to mesh');
      }
    },

    // --- experimental WebTransport probe -----------------------------------------
    // The browser side can speak WebTransport; the SERVER side needs an HTTP/3
    // endpoint with UDP ingress, which Render does not provide. This probe reports
    // client capability only and never claims to be equivalent to UDP media.
    async probeWebTransport(endpoint) {
      if (!api.caps.webtransport) return { ok: false, reason: 'browser has no WebTransport support' };
      if (!endpoint) return { ok: false, reason: 'no endpoint configured (needs an HTTP/3 server with UDP)' };
      try {
        const wt = new WebTransport(endpoint);
        await wt.ready;
        const dt = await wt.createBidirectionalStream();
        dt.writable.getWriter().write(new Uint8Array([1, 2, 3]));
        return { ok: true, reason: 'datagram stream opened' };
      } catch (e) {
        return { ok: false, reason: String(e.message || e).slice(0, 120) };
      }
    },

    async probeWebTransportCapability() {
      const res = await api.probeWebTransport(null);
      api.report('webtransport client support: ' + (res.ok ? 'yes' : 'no') + ' (' + res.reason + ')');
      return res;
    }
  };

  function isRelayFor(peerId) {
    if (!api.topology || !api.topology.relays) return false;
    for (const r of api.topology.relays) {
      if (r.peerId === (state.self && state.self.peerId) && (r.viewers || []).indexOf(peerId) !== -1) return true;
    }
    return false;
  }

  return api;
})();

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('script load failed: ' + src));
    document.head.appendChild(s);
  });
}
