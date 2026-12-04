# Architecture

Auren Media is a **transport independent** live streaming core. The application
layer never learns what carries the media; a policy function decides, the server
publishes the decision, and the client executes it.

## 1. Module map

| Module | File | Responsibility | Replaceable? |
|---|---|---|---|
| Signaling and session management | `src/index.js` (WebSocket section) | room presence, SDP/ICE relay, session resume, heartbeat | yes |
| Transport abstraction | `src/transport.js` | policy + topology, pure functions | yes |
| Media capture and encoding | `public/app.js` (`startLocal`) | camera capture, simulcast, screen share | yes |
| WebRTC peer connectivity | `public/app.js` (`newPC`, `negotiate`) | peer connections, glare handling | yes |
| ICE / STUN / TURN | `ICE_SERVERS`, `TURN_*` env | candidate gathering, relay fallback | config only |
| Peer assisted distribution | `src/transport.js` (`buildTopology`) + relay role in the client | relay promotion, fan-out, demotion | yes |
| SFU integration | `src/index.js` (`livekitToken`) + `Transport.connectSfu` | token minting, SDK adapter, mesh fallback | yes |
| Adaptive bitrate and congestion control | `public/app.js` (`adaptBitrate`) | per peer bitrate clamp, layer weights | yes |
| Monitoring and benchmarking | `/metrics`, `bench/bench.js`, Actions workflows | capacity measurement, alerting | yes |
| Identity, rooms, chat, moderation | `src/index.js`, `src/store.js` | product layer - **transport agnostic** | no |

The product layer is the point: it is identical in mesh, peer-assist and SFU
mode. That is what makes the SFU migration a deployment change.

## 2. Runtime topology

```
             +--------------------------------------------------+
 browser A  |  Render free instance (512 MB, 0.1 CPU)             |
 (host)  ---+  /api/*  rooms, auth, chat, moderation, metrics     |
             |  /ws     signaling: SDP + ICE relay, presence        |
 browser B  |  in-memory room map + Neon (durable)                 |
 (viewer) --+  transport policy: selectPlan -> buildTopology      |
 browser C  |                                                  |
 (relay)  --+--------------------------------------------------+
    |            |                    |                |
    |            |                    |                +-- B2 (recordings, after the fact)
    |            |                    +-- Neon Postgres (users, rooms, participants,
    |            |                        chat, moderation, transport_events, benchmark_runs)
    |            +-- Cloudflare DNS: stream.gemi.name.ng
    |
    +=== media (never touches the server) ===>
        mesh:      host <-> viewer
        peer-assist: host -> relay -> viewer
        sfu:       host -> SFU -> viewer
```

**Media never touches the Render instance.** That is a cost decision, not a
technical preference: Render free includes 5 GB of egress per month, and a
server side relay would spend that in roughly 90 minutes of a 100 viewer stream
at 2 Mbps. Keeping the media peer to peer is what makes 5000 rooms possible on
a 512 MB box.

## 3. Signaling flow

1. The client opens `/ws?room&token&name&role[&peer&session]`.
2. The server validates the room, the host token or the room password, and the
   room caps, and adds the peer.
3. The server computes the transport plan and the topology **before** answering,
   and sends them in the `joined` message together with the peer list.
4. Every join, leave and network update recomputes the plan and broadcasts
   `{t:'topology', topology, plan}`.
5. Clients reconcile: they close the connections the topology no longer wants
   and open the ones it does. The application layer is not involved.

## 4. Distribution strategy

| Mode | When | Media path | Cost | Limit |
|---|---|---|---|---|
| `mesh` | room <= 6 peers | host <-> every viewer | $0 | host uplink |
| `peer-assist` | room > 6 peers, a relay qualifies | host -> relays -> viewers | $0 | relay uplink, host uplink |
| `sfu` | `LIVEKIT_*` configured | host -> SFU -> viewers | $0 only on a UDP box | SFU CPU and egress |

Automatic selection is a pure function of the room size, the measured network
of the peers and the availability of an SFU. See
[TRANSPORT-INTERFACE.md](TRANSPORT-INTERFACE.md) for the exact rules.

### Why the mesh is not a full mesh

A true full mesh of 100 peers is 4950 peer connections and 100 uploads of the
same stream. The host uplink cannot carry that. Peer-assisted distribution
keeps the host's upload at *one copy per relay*, and lets the relays carry the
fan-out, which is how a single broadcaster reaches 100 viewers without a paid
SFU.

## 5. Data model (Neon)

| Table | Purpose |
|---|---|
| `users`, `rooms`, `participants`, `chat_messages`, `moderation_log`, `infra_stats` | product data |
| `edge_heartbeat` | the last known state of the edge, so a restart does not lose the picture |
| `transport_events` | every transport decision: room, mode, reason, room size, relay count |
| `benchmark_runs` | the full JSON of every real viewer benchmark |

Migrations are plain SQL files in `migrations/`, applied in order at start up
and idempotent (`CREATE TABLE IF NOT EXISTS`). The application degrades to an
in-memory store when `DATABASE_URL` is missing.

## 6. Operating envelope (measured, not designed)

| Limit | Value | Source |
|---|---|---|
| WebSocket connections | 3000 sustained over 400 rooms | `docs/CAPACITY-REPORT.md` |
| Memory at that load | 119.7 MB peak RSS | same |
| CPU at that load | 0.1-0.3 % steady | same |
| Media capacity | host uplink, then relay uplink | same |
| Server side media relay | **not possible** | Render has no UDP and 5 GB egress |

## 7. Infrastructure

| Piece | Provider | Cost | Role |
|---|---|---|---|
| Backend + signaling | Render free (Oregon) | $0 | API, WebSocket, metrics |
| Database | Neon free | $0 | durable state |
| Scheduled work | GitHub Actions | $0 | keepalive, benchmarks, monitoring |
| Public dashboard | GitHub Pages | $0 | benchmark results |
| Incident log | GitHub Issues | $0 | automated failure analysis |
| DNS | Cloudflare | $0 | `stream.gemi.name.ng` |
| Media | peer to peer | $0 | never touches our servers |
| Recordings | Backblaze B2 | $0 | optional, after the fact |

See [DEPLOYMENT.md](DEPLOYMENT.md) for the deployment procedure and
[UDP-OPTIONS.md](UDP-OPTIONS.md) for the measured UDP situation.
