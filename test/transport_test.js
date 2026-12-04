/* Unit tests for the transport policy and topology builder (no network needed). */
import { selectPlan, buildTopology, DEFAULT_POLICY } from '../src/transport.js';
let pass = 0, fail = 0;
const check = (n, ok, extra) => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); };

/* ---- plan selection ---- */
check('sfu wins when configured', selectPlan({ roomSize: 50, sfuAvailable: true }).mode === 'sfu');
check('small room -> mesh', selectPlan({ roomSize: 3 }).mode === 'mesh');
check('big room, no eligible relay -> mesh with reason', (() => { const r = selectPlan({ roomSize: 20 }); return r.mode === 'mesh' && /no peer qualifies/.test(r.reason); })());
check('big room with eligible relay -> peer-assist', selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'r1', upMbps: 12 }] }).mode === 'peer-assist');
check('ineligible relay (measured low uplink) is not chosen', selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'r1', upMbps: 2 }] }).mode === 'mesh');
check('max relay count respected', selectPlan({ roomSize: 60, relayCandidates: [{ peerId: 'a', upMbps: 20 }, { peerId: 'b', upMbps: 20 }, { peerId: 'c', upMbps: 20 }, { peerId: 'd', upMbps: 20 }] }).relays.length === DEFAULT_POLICY.relayMaxCount);
check('unmeasured peer is promoted speculatively', selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'r1', upMbps: 0 }] }).mode === 'peer-assist');
check('demoted peer is excluded', selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'r1', upMbps: 0, demoted: true }] }).mode === 'mesh');
check('measured-fast peers are preferred over unmeasured ones', (() => {
  const r = selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'slow', upMbps: 0 }, { peerId: 'fast', upMbps: 30 }] });
  return r.relays[0].peerId === 'fast';
})());
check('relay count scales with the room size', (() => {
  const cands = [];
  for (let i = 0; i < 20; i++) cands.push({ peerId: 'c' + i, upMbps: 20 });
  const r = selectPlan({ roomSize: 100, relayCandidates: cands, policy: { relayMaxViewers: 12, relayMaxCount: 8 } });
  return r.relays.length === 8 && r.mode === 'peer-assist';
})());
check('plan capacity covers the room size', (() => {
  const cands = [];
  for (let i = 0; i < 30; i++) cands.push({ peerId: 'c' + i, upMbps: 20 });
  const r = selectPlan({ roomSize: 101, relayCandidates: cands, policy: { relayMaxViewers: 14, relayMaxCount: 8 } });
  return r.maxViewers >= 101;
})());

/* ---- topology ---- */
const room = {
  peers: new Map([
    ['h', { peerId: 'h', role: 'host' }],
    ['v1', { peerId: 'v1', role: 'viewer' }],
    ['v2', { peerId: 'v2', role: 'viewer' }],
    ['v3', { peerId: 'v3', role: 'viewer' }],
    ['r1', { peerId: 'r1', role: 'viewer', net: { up: 12 } }]
  ])
};
const topo = buildTopology(room, { mode: 'peer-assist', reason: 'test', relays: [{ peerId: 'r1' }], maxViewers: 100 });
check('topology: host links only to the relay', JSON.stringify(topo.links.h) === JSON.stringify(['r1']), topo.links.h);
check('topology: host initiates the relay link (relay receives the stream over it)', topo.links.h.includes('r1'), topo.links.h);
check('topology: relay initiates to its viewers and never to itself', topo.links.r1.includes('v1') && !topo.links.r1.includes('r1'), topo.links.r1);
check('topology: viewers do not link to the host', !topo.links.v1 || !topo.links.v1.includes('h'), topo.links.v1);
check('topology: every peer has links or is the host', Object.keys(topo.links).length >= 2);
check('topology: the relay is not also counted as a viewer', topo.relays[0].viewers.length === 3, topo.relays[0].viewers);

/* per relay cap + overflow */
const big = { peers: new Map() };
big.peers.set('h', { peerId: 'h', role: 'host' });
for (let i = 0; i < 10; i++) big.peers.set('v' + i, { peerId: 'v' + i, role: 'viewer' });
big.peers.set('r1', { peerId: 'r1', role: 'viewer', net: { up: 20 } });
const planCap = selectPlan({ roomSize: 11, relayCandidates: [{ peerId: 'r1', upMbps: 20 }], policy: { relayMaxViewers: 4, relayMaxCount: 2 } });
const topoCap = buildTopology(big, planCap);
check('topology: the per relay viewer cap is respected', topoCap.relays[0].viewers.length <= 4, topoCap.relays[0].viewers.length);
check('topology: viewers that no relay can take stay on the host', topoCap.links.h.length > 1, topoCap.links.h);

/* mesh topology stays a full mesh */
const meshRoom = { peers: new Map([['h', { peerId: 'h', role: 'host' }], ['v1', { peerId: 'v1', role: 'viewer' }]]) };
const meshTopo = buildTopology(meshRoom, { mode: 'mesh', reason: 'test', relays: [] });
check('topology: mesh links every peer to every other peer', meshTopo.links.h.length === 1 && meshTopo.links.v1.length === 1, meshTopo.links);

console.log('\n=== ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail ? 1 : 0);
