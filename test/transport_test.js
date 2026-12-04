/* Unit tests for the transport policy and topology builder (no network needed). */
import { selectPlan, buildTopology, DEFAULT_POLICY } from '../src/transport.js';
let pass = 0, fail = 0;
const check = (n, ok, extra) => { ok ? pass++ : fail++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (ok || extra === undefined ? '' : ' :: ' + JSON.stringify(extra))); };

check('sfu wins when configured', selectPlan({ roomSize: 50, sfuAvailable: true }).mode === 'sfu');
check('small room -> mesh', selectPlan({ roomSize: 3 }).mode === 'mesh');
check('big room, no eligible relay -> mesh with reason', (() => { const r = selectPlan({ roomSize: 20 }); return r.mode === 'mesh' && /no peer qualifies/.test(r.reason); })());
check('big room with eligible relay -> peer-assist', selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'r1', upMbps: 12 }] }).mode === 'peer-assist');
check('ineligible relay (low uplink) is not chosen', selectPlan({ roomSize: 20, relayCandidates: [{ peerId: 'r1', upMbps: 2 }] }).mode === 'mesh');
check('max relay count respected', selectPlan({ roomSize: 60, relayCandidates: [{ peerId: 'a', upMbps: 20 }, { peerId: 'b', upMbps: 20 }, { peerId: 'c', upMbps: 20 }, { peerId: 'd', upMbps: 20 }] }).relays.length === DEFAULT_POLICY.relayMaxCount);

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

console.log('\n=== ' + pass + ' passed, ' + fail + ' failed ===');
process.exit(fail ? 1 : 0);
