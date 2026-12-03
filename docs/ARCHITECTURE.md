# Architecture

## Topology

```
                        +-----------------------------+
   browser A (host) ---+-->  Render free instance      |--- Neon Postgres (pooled)
   browser B (viewer) -+    |  API / WS / chat / auth   |    users, rooms, participants,
   browser C (viewer) -+    +-----------------------------+    chat, moderation, stats
        ^    |             |  room map (in-memory)        |
        |    +-- media ----+  ICE relay (offer/answer/candidate)
        |                   |  session tokens, moderation  |
        +--> STUN only     +-----------------------------+--- B2 (recordings, after the fact)
             (no TURN)              ^          ^
                                  Cloudflare DNS: stream.gemi.name.ng
```

## Media path: WebRTC mesh, with a documented SFU escalation

Mesh was chosen **after** comparing it against SFU, not by default.

| | WebRTC mesh (shipped) | SFU (mediasoup / LiveKit) |
|---|---|---|
| Server media cost | **zero** - the server only relays SDP/ICE | high - every stream is ingested and re-sent |
| Fits a 512 MB Render free box | **yes** | no - mediasoup needs 1 GB+, LiveKit needs a dedicated box |
| Viewer capacity | limited by **host uplink**, not by the server | limited by server CPU/egress |
| Host uplink at 10 viewers, 2.5 Mbps top layer | 25 Mbps | ~2.5 Mbps (one upstream per host) |
| Operational cost | $0 | $0 only on a bigger free box (Oracle A1) - not available to us |
| Failure mode | host upload saturates; viewers degrade | server CPU saturates |

**The mesh is the right choice here** because the only compute we are given is one 0.1-CPU
Render instance. Turning every viewer's traffic into server traffic would spend that CPU on
media instead of on signaling. The mesh moves the fan-out cost onto the host's uplink, which
is the honest bottleneck for a single broadcaster.

Mitigations already in the client, so a single host can still serve many viewers:

- **Simulcast** - three encodings (300 kbps / 1.5 Mbps / 2.5 Mbps) so a weak viewer pulls the
  low layer instead of forcing the host up.
- **Adaptive bitrate** - the client polls `getStats()` every 5 s and clamps
  `maxBitrate` and `scaleResolutionDownBy` when packet loss > 3 % or RTT > 400 ms.
- **Room caps** - `MAX_PEERS_PER_ROOM` (6 viewers + 3 hosts) keeps the fan-out finite and
  the server's peer map small.

**Escalation path (documented, not implemented, no free resources to do it here):** an SFU
becomes necessary when one host must serve > 6 viewers reliably, or when viewers sit behind
symmetric NAT (no TURN). The seam is already there - `ICE_SERVERS` is a config value, and the
room object carries a media-mode field. Running mediasoup or LiveKit on an Oracle Always Free
A1 (4 Ampere cores / 24 GB, ARM) is the standard zero-cost way to get a real SFU; switching a
room to SFU mode means pointing its peers at the SFU's ICE endpoint and replacing the
`signal` relay with the SFU's own offer/answer. No application rewrite is required.

## Components and why they are merged or split

| Component | Runs where | Note |
|---|---|---|
| API (rooms, auth, moderation, recordings) | Render instance | stateless - safe to redeploy |
| Signaling (offer/answer/ICE relay, presence) | same process, `/ws` | one WS multiplexes every room; a second instance would need sticky routing or a pub/sub bus |
| Chat | same process, persisted to Neon | history via `GET /api/rooms/:id/chat` |
| Auth | same process | scrypt hashes + HS256 JWT, no external IdP |
| Room registry | in-memory map + Neon mirror | in-memory is authoritative for live state so a cold start never reads stale rows |
| Stats sampler | 30 s timer -> `infra_stats` | powers the dashboard history |
| Room reaper | 30 s timer | drops peers silent for 90 s, ends rooms idle for 15 min |
| Database | Neon (pooled, 5 conns) | indexes on `rooms(status)`, `participants(room_id,last_seen)`, `chat(room_id,created_at)` |
| Storage | B2 `auren-recordings` | uploads only; live media never touches it |

## Data model

```
users ──< rooms ──< participants
               └──< chat_messages
moderation_log (room_id, action, target)
infra_stats  (ts, rooms, hosts, viewers, connections, rss_mb, cpu_pct)
```

## Failure behaviour

- **Neon unreachable** - the store falls back to in-memory maps; rooms and chat keep working,
  persistence resumes when the DB returns. `/health` reports `db:false`.
- **Render spin-down** - after 15 min idle the instance sleeps and cold-starts in ~1 min; the
  client reconnects with exponential backoff (1 s -> 8 s) and re-joins the room.
- **Peer loss** - the server reaps peers silent for 90 s; the client restarts ICE on
  `failed`/`disconnected` peer connections.
- **B2 unavailable** - recording upload returns 503; live streaming is unaffected.
