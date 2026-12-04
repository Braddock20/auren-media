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
  const eligible = (ctx.relayCandidates || []).filter((r) => (r.upMbps || 0) >= p.relayMinUplinkMbps);
  if (!eligible.length) {
    return {
      mode: 'mesh',
      reason: 'room exceeds the mesh cap but no peer qualifies as a relay (needs ' + p.relayMinUplinkMbps + ' Mbps uplink)',
      maxViewers: p.meshMaxPeers, relays: []
    };
  }
  const relays = eligible.slice(0, p.relayMaxCount).map((r) => ({ peerId: r.peerId, upMbps: r.upMbps, viewers: [] }));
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
 *               only to their relay.
 */
export function buildTopology(room, plan) {
  const peers = [...room.peers.values()];
  const host = peers.find((x) => x.role === 'host');
  const relayIds = (plan.relays || []).map((r) => r.peerId);
  // a relay is a viewer that got promoted - it must not also be in the viewer pool
  const viewers = peers.filter((x) => x.role === 'viewer' && !relayIds.includes(x.peerId));
  const links = {};
  const add = (a, b) => { (links[a] = links[a] || []).push(b); };

  if (plan.mode === 'mesh' || !host) {
    for (const a of peers) for (const b of peers) if (a.peerId !== b.peerId) add(a.peerId, b.peerId);
    return { mode: 'mesh', reason: plan.reason, links, relays: [] };
  }

  const relays = peers.filter((x) => relayIds.includes(x.peerId));
  const served = new Set();
  const perRelay = plan.maxViewers ? Math.max(1, Math.floor((viewers.length) / Math.max(1, relays.length))) : viewers.length;

  for (const r of relays) {
    const mine = viewers.filter((v) => !served.has(v.peerId)).slice(0, perRelay);
    mine.forEach((v) => { served.add(v.peerId); r.assigned = (r.assigned || []).concat([v.peerId]); });
    add(host.peerId, r.peerId);      // relay receives the stream
    for (const v of mine) add(r.peerId, v.peerId);  // relay re-publishes to its viewers
  }
  // viewers that no relay could take stay on the host (and are told why)
  for (const v of viewers) {
    if (!served.has(v.peerId)) { add(host.peerId, v.peerId); v.overflow = true; }
  }
  return {
    mode: 'peer-assist',
    reason: plan.reason,
    host: host.peerId,
    relays: relays.map((r) => ({ peerId: r.peerId, viewers: (r.assigned || []), upMbps: (r.net && r.net.up) || 0 })),
    links
  };
}
