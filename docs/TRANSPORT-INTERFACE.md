# Transport interface specification

This is the contract between the **application layer** (rooms, identity, chat,
moderation, recordings) and the **media transport**. Nothing in the application
layer knows whether the media travels over a WebRTC mesh, a peer relay, an SFU
or an experimental WebTransport datagram.

The rule that keeps the system transport independent:

> The application asks the server for a **plan**. The server decides. The client
> executes the plan. The application never picks a transport.

---

## 1. The contract in one page

| Concept | Where it lives | Who owns it |
|---|---|---|
| `selectPlan(ctx)` | `src/transport.js` | server (pure function, unit tested) |
| `buildTopology(room, plan)` | `src/transport.js` | server (pure function, unit tested) |
| Plan | carried in the `joined` and `topology` messages | server |
| Topology | carried in the `joined` and `topology` messages | server |
| Execution | `public/transport.js` (`Transport` module) | browser |
| Audit trail | `transport_events` table (Neon) | server |

A client never infers a topology. It applies the one it is given. This is what
makes an SFU swap a configuration change instead of a rewrite.

---

## 2. Plan

```js
{
  mode: 'mesh' | 'peer-assist' | 'sfu',
  reason: 'human readable, shown in the client diagnostics',
  maxViewers: number,      // the capacity this plan was sized for
  relays: [                // empty unless mode === 'peer-assist'
    { peerId, upMbps, viewers: [], maxViewers }
  ]
}
```

Decision order in `selectPlan()`:

1. an SFU is configured and reachable -> `sfu`
2. room size <= `meshMaxPeers` -> `mesh`
3. a peer qualifies as a relay -> `peer-assist`
4. otherwise -> `mesh` with the reason "no peer qualifies as a relay"

### Relay qualification (measurement driven, never assumed)

```
eligible(peer) = not demoted AND (
    peer.upMbps is unknown (0)          -> promoted speculatively
 OR peer.upMbps >= RELAY_MIN_UPLINK_MBPS (8)
 OR peer.upMbps >= hostUpMbps * 0.25    -> can forward a fraction of the stream
)
```

The relative floor (`hostUpMbps * 0.25`) exists because the absolute 8 Mbps
threshold is meaningless without a host measurement: a broadcaster on a slow
uplink would demote every relay and collapse the room back into a mesh. When
the host has no measurement yet, the absolute threshold is used on its own.

Demotion is symmetric: when a relay's measured rate drops below the floor it is
removed from the pool and another viewer is promoted. Demoted peers are tracked
per room in `room.demoted`.

### How many relays

```
overflow  = roomSize - meshMaxPeers
needed    = ceil(overflow / relayMaxViewers)
chosen    = min(needed, relayMaxCount, eligible candidates)
```

Peers that already proved their uplink are preferred over unmeasured ones, so
the plan converges on the peers that are actually fast.

---

## 3. Topology

```js
{
  mode: 'mesh' | 'peer-assist',
  reason: string,
  host: peerId,                      // peer-assist only
  relays: [ { peerId, viewers: [...], upMbps } ],
  links:  { peerId: [peerId, ...] },  // peers this peer must INITIATE to
  accept: { peerId: [peerId, ...] }   // peers that will INITIATE to this peer
}
```

**`links` and `accept` are both required.** A connection is a single
bidirectional WebRTC session, but only one side sends the offer. The topology
therefore states, for every edge, who initiates and who expects:

| edge | links (initiate) | accept (expect) |
|---|---|---|
| host -> relay | `links[host] += relay` | `accept[relay] += host` |
| relay -> viewer | `links[relay] += viewer` | `accept[viewer] += relay` |
| viewer -> host (overflow) | `links[host] += viewer` | `accept[viewer] += host` |

Getting this wrong is silent and destructive: if only `links` existed, the
relay would close the connection to the host because the host was not in
`links[relay]`, and the stream died in the middle. That is exactly the bug
found in v3.1 - see `docs/FAILURE-ANALYSIS.md` row 21.

### Mesh topology

In `mesh` mode every peer links to every other peer (both directions). The
client still only lets the **host** initiate: the viewer side answers, and its
6 second fallback offer exists for the case where the host's offer is lost.

---

## 4. Client transport interface (`public/transport.js`)

```js
Transport.applyPlan({ plan, mediaMode, livekitUrl, livekitToken })
Transport.applyTopology({ topology, plan })
Transport.shouldConnect(peerId)   -> boolean
Transport.publishStream()         -> MediaStream | null
Transport.setRelaySource(stream)
Transport.isRelay()               -> boolean
Transport.reconcile()             // close what the topology dropped, open the rest
Transport.connectSfu(plan)        // SFU adapter, falls back to mesh
Transport.probeWebTransport(endpoint)
```

### Rules the client follows

1. **Apply the topology before the peer list.** The `joined` message carries the
   topology, so the client knows who to connect to before it sees any peer. A
   client that connects first and reconciles later causes an offer storm.
2. **Never initiate to a peer that is not in `links[me]`.** Offering to a peer
   that is also offering produces glare. The client rolls its offer back if the
   other side offers first (`setLocalDescription({type:'rollback'})`).
3. **Keep a connection that is in `accept[me]`.** Those are the peers that
   will connect to us.
4. **A relay publishes the stream it received, not its own camera.**
   `Transport.setRelaySource()` is called when a track arrives from the host;
   `Transport.publishStream()` returns that source for a relay and
   `state.local` for the host.
5. **A relay does not use simulcast.** Simulcast layers cannot be built on top
   of a received track, so a relay sends a single encoding. The quality a relay
   forwards is the quality it received.

### Transport capability probe

`probeWebTransport(endpoint)` opens a datagram stream when an HTTP/3 endpoint
is configured. It is **experimental** and is never presented as equivalent to
UDP: WebTransport is QUIC based, it is head-of-line blocked at the stream level,
and it needs an HTTP/3 server with UDP ingress - which Render does not provide.
On the current infrastructure the probe reports the client capability only.

---

## 5. Server interface

### Messages (WebSocket `/ws`)

| Message | Direction | Purpose |
|---|---|---|
| `joined` | server -> client | self identity, peer list, ICE servers, **plan**, **topology**, media mode, SFU credentials |
| `peer-joined` / `peer-left` | server -> client | presence |
| `topology` | server -> client | the new plan and topology after every join, leave or network update |
| `signal` | client <-> client | SDP and ICE, relayed verbatim |
| `net` | client -> server | measured uplink, downlink, RTT |
| `host` | client -> server | the broadcaster's media state (camera on/off, error) |
| `chat`, `ping`, `pong`, `error`, `kicked`, `room-ended` | both | product traffic |

### Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/transport/events` | the last 100 transport decisions (room, mode, reason, room size) |
| `GET /api/bench/runs` | the benchmark history stored in Neon |
| `POST /api/bench/report` | store a benchmark run (requires `BENCH_TOKEN`) |

---

## 6. Environment seams

| Variable | Default | Meaning |
|---|---|---|
| `MESH_MAX_PEERS` | 6 | room size at which the mesh stops being used |
| `RELAY_MIN_UPLINK_MBPS` | 8 | absolute relay uplink threshold |
| `RELAY_MAX_VIEWERS` | 12 | viewers one relay may serve |
| `RELAY_MAX_COUNT` | 8 | maximum relays per room |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | - | enables SFU mode |
| `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | - | TURN for symmetric NAT |
| `ICE_SERVERS` | Google + Cloudflare STUN | STUN list sent to clients |

Every one of these is read at request time. Changing them needs a redeploy and
no code change, and no application layer is aware of any of them.

---

## 7. Adding a transport

A new transport must implement exactly this:

1. `selectPlan()` returns the new mode when the new transport is available.
2. `buildTopology()` returns the edges for the new mode.
3. `public/transport.js` executes the mode: it must be able to publish
   (`publishStream`) and to accept an incoming connection.
4. The client must be able to say which peers it initiates to.

If the transport needs a server side component (an SFU, a TURN server), it is
configured by environment variables and nothing else in the application changes.
That is the whole test of transport independence: **the room, identity, chat and
moderation code must not be touched.**
