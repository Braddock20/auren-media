/**
 * Transport abstraction: the application layer (rooms, identity, chat) never talks to a
 * transport directly. It asks for a plan; the plan says which transport carries the media.
 *
 * Transports:
 *   mesh        - browser-to-browser WebRTC (UDP where the network allows it)
 *   peer-assist - one or more relay peers re-publish the host stream to their viewers
 *   sfu         - an external SFU (LiveKit) forwards the media
 *
 * The policy below is deliberately a pure function so it can be unit tested and so the
 * same decision can be made on the server (authoritative) and in the browser (preview).
 *
 * Relay candidacy is MEASUREMENT driven, never assumed:
 *   upMbps === 0        -> the peer has not published anything yet, so it is promoted
 *                          speculatively and demoted later if the measurement is bad.
 *   upMbps >= threshold -> the peer has proven it can carry the stream, it is preferred.
 *   0 < upMbps < thr    -> the peer has measured TOO SLOW and is not eligible.
 */

export const DEFAULT_POLICY = {
  meshMaxPeers: 6,       // peers in one mesh before it becomes a fan-out problem
  relayMinUplinkMbps: 8, // a relay must be able to take the stream itself
  relayMaxViewers: 12,   // viewers one relay may serve
  relayMaxCount: 3,
  sfuMaxViewers: 500
};

export function selectPlan(ctx) {
  const p = { ...DEFAULT_POLICY, ...(ctx.policy || {}) };
  const roomSize = ctx.roomSize || 0;
  if (ctx.sfuAvailable) {
    return { mode: 'sfu', reason: 'an SFU is configured and reachable', maxViewers: p.sfuMaxViewers, relays: [] };
  }
  if (roomSize <= p.meshMaxPeers) {
    return { mode: 'mesh', reason: 'room fits the mesh cap (' + roomSize + '/' + p.meshMaxPeers + ')', maxViewers: p.meshMaxPeers, relays: [] };
  }
  // A peer is eligible when it was not demoted AND we have no evidence that it is too slow.
  // The absolute threshold only means something next to the host's own measured rate:
  // a relay that cannot forward even a fraction of the broadcaster's stream is not
  // a relay. Without a host measurement the absolute threshold is used on its own.
  const hostUp = ctx.hostUpMbps || 0;
  const floor = hostUp > 0 ? hostUp * 0.25 : p.relayMinUplinkMbps;
  const candidates = (ctx.relayCandidates || []).filter(
    (r) => !r.demoted && (!(r.upMbps > 0) || r.upMbps >= p.relayMinUplinkMbps || r.upMbps >= floor)
  );
  if (!candidates.length) {
    return {
      mode: 'mesh',
      reason: 'room exceeds the mesh cap but no peer qualifies as a relay (needs ' + p.relayMinUplinkMbps + ' Mbps uplink)',
      maxViewers: p.meshMaxPeers,
      relays: []
    };
  }
  // How many relays does this room actually need? Each relay can serve relayMaxViewers.
  const overflow = roomSize - p.meshMaxPeers;
  const needed = Math.max(1, Math.ceil(overflow / p.relayMaxViewers));
  const want = Math.min(p.relayMaxCount, Math.min(needed, candidates.length));
  // Prefer peers that already proved their uplink, then unmeasured ones.
  const measured = candidates.filter((r) => (r.upMbps || 0) >= p.relayMinUplinkMbps);
  const unmeasured = candidates.filter((r) => measured.indexOf(r) === -1);
  const ordered = measured.concat(unmeasured);
  const relays = ordered.slice(0, want).map((r) => ({
    peerId: r.peerId,
    upMbps: r.upMbps || 0,
    viewers: [],
    maxViewers: p.relayMaxViewers
  }));
  return {
    mode: 'peer-assist',
    reason: 'room exceeds the mesh cap; ' + relays.length + ' relay peer(s) will carry the extra viewers',
    maxViewers: p.meshMaxPeers + relays.length * p.relayMaxViewers,
    relays
  };
}

/**
 * Build the connection topology for a room.
 * mesh      -> everyone connects to everyone (the classic full mesh).
 * peer-assist-> the host connects only to the relays; each relay connects to the host
 *               (to receive the stream) and to the viewers it serves; viewers connect
 *               only to their relay. Viewers that no relay can take stay on the host
 *               and are marked as overflow.
 */
export function buildTopology(room, plan) {
  const peers = [...room.peers.values()];
  const host = peers.find((x) => x.role === 'host');
  const relayIds = (plan.relays || []).map((r) => r.peerId);
  // a relay is a viewer that got promoted - it must not also be in the viewer pool
  const viewers = peers.filter((x) => x.role === 'viewer' && !relayIds.includes(x.peerId));
  // links = the peers this peer must INITIATE a connection to (it carries the media)
  // accept = the peers that will initiate a connection to this peer
  // Both sides of an edge need to know about it, otherwise one side tears the
  // connection down while the other is still using it.
  const links = {};
  const accept = {};
  const add = (a, b) => { (links[a] = links[a] || []).push(b); };
  const acc = (a, b) => { (accept[a] = accept[a] || []).push(b); };

  if (plan.mode === 'mesh' || !host) {
    for (const a of peers) for (const b of peers) if (a.peerId !== b.peerId) { add(a.peerId, b.peerId); acc(a.peerId, b.peerId); }
    return { mode: 'mesh', reason: plan.reason, links, accept, relays: [] };
  }

  const relays = peers.filter((x) => relayIds.includes(x.peerId));
  const capEntry = (plan.relays || []).find((r) => r.maxViewers);
  const cap = (capEntry && capEntry.maxViewers) || DEFAULT_POLICY.relayMaxViewers;
  const relayOut = relays.map((r) => ({ peerId: r.peerId, viewers: [], upMbps: (r.net && r.net.up) || 0 }));
  const served = new Set();

  // Round robin over the relays, never exceeding the per relay cap.
  for (const v of viewers) {
    let placed = false;
    for (let k = 0; k < relayOut.length; k++) {
      const entry = relayOut[(k + viewers.indexOf(v)) % relayOut.length];
      if (entry.viewers.length < cap) {
        entry.viewers.push(v.peerId);
        served.add(v.peerId);
        placed = true;
        break;
      }
    }
    if (!placed) v.overflow = true;
  }
  for (const r of relayOut) {
    add(host.peerId, r.peerId);                  // the host sends the stream to the relay
    acc(r.peerId, host.peerId);                  // the relay expects the host to connect
    for (const v of r.viewers) {
      add(r.peerId, v);                          // the relay re-publishes it to its viewers
      acc(v, r.peerId);                          // the viewer expects the relay to connect
    }
  }
  // viewers that no relay could take stay on the host (and are told why)
  for (const v of viewers) {
    if (!served.has(v.peerId)) { add(host.peerId, v.peerId); acc(v.peerId, host.peerId); v.overflow = true; }
  }
  return {
    mode: 'peer-assist',
    reason: plan.reason,
    host: host.peerId,
    relays: relayOut,
    links,
    accept
  };
}
