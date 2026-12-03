# Strategy: how far zero dollars actually goes

This is the plan that turns the hard limits we measured into design decisions, with the
arithmetic shown so the trade-offs can be re-checked when the numbers change.

## 1. The constraint set (measured, not assumed)

| Constraint | Value | Where it came from |
|---|---|---|
| Render free instance | 512 MB RAM, 0.1 CPU, 1 instance, sleeps after 15 idle min | Render docs + our probes |
| Render free hours | **750 h per workspace, shared by all free services** | Render docs ("750 Free instance hours/workspace/month") |
| Services on that pool | 3 (auren-media, Insta, Tikgrapi) | Render API |
| Neon free | 1 GB/project, 100 CU-h/month, scale-to-zero after 5 min | Neon docs |
| B2 | master key = native API only; 10 GB free | B2 docs |
| Cloudflare Workers | 100k req/day, 10 ms CPU | CF docs |
| Media ingress on Render | **HTTP/TLS only - no UDP** | Render platform |
| Free credentialed TURN | **none obtainable** | our STUN/TURN probe |

## 2. The hours math - why the keepalive has a window

Always-on is not free even when the service costs nothing, because the free instance-hours
are a **shared, finite pool**.

| Policy | auren-media hours/month | left for Insta + Tikgrapi | auren availability |
|---|---|---|---|
| Never keep awake | ~0 | 750 h (375 h each) | sleeps after 15 min; ~30-75 s cold start |
| **Windowed keepalive 07:00-23:00 MSK** | **480 h** | **270 h (135 h each, ~4.5 h/day)** | **always on 16 h/day**, wakes on demand at night |
| Always on, 24/7 | 720 h | 30 h total | always on - but the bots are starved |

We chose the middle row. The bots are idle most of the day (both were asleep when we
measured them), 4.5 h/day of bot uptime is not enough for an always-on DM bot - so if the
bots start needing more hours, the window must shrink before auren grows. The window is a
single pair of variables in the keepalive workflow; nothing in the application depends on it.

Waking on demand is cheap: the Render cold start measured 30-75 s, the client already
reconnects with 1 s -> 8 s backoff, and a manual run of the keepalive workflow with
`force: true` brings it up instantly.

## 3. The capacity math - where each limit bites

**Signaling (the server side).** Measured: 2999 concurrent connections in 400 rooms, peak
RSS 109 MB, on a 512 MB / 0.1 CPU box.

    memory per connection  ~= 109 MB / 3000 ~= 36 KB
    headroom               ~= (512 - 120) MB / 36 KB ~= 11000 connections
    CPU per connection     ~= 0 at 3000 conns (8-10 % of one core total)

So memory, not CPU, is the wall - and the wall is roughly 3.5x above what we have measured.
The next hard stop is the room cap (5000 rooms), which is cheap to raise but eventually
needs the rooms to live in Neon/Redis rather than in the process.

**Media (the client side).** The server never carries video, so the media ceiling is the
*host's uplink*, not ours:

    viewers per host  ~= uplink_Mbps / per_viewer_Mbps
    at 25 Mbps uplink, 2.5 Mbps top layer  ->  ~10 viewers
    at 25 Mbps uplink, 1.5 Mbps mid layer   ->  ~16 viewers
    at 10 Mbps uplink (typical home upload) ->  ~4 viewers at top layer

That is why v2 added **per-viewer negotiation** instead of a global bitrate: the viewer
reports its own downlink (`navigator.connection.downlink` + measured RTT), the host clamps
*that peer's* `maxBitrate` to 70 % of what the viewer can actually receive, and the layer
weights (12 % / 38 % / 50 %) shift down for weak viewers. A weak viewer no longer forces
the host to push 2.5 Mbps at it - which is exactly what used to waste the uplink that the
strong viewers needed.

**Admission control.** The host reports its measured uplink, and the server computes how
many viewers that uplink can actually carry (`floor(up_Mbps / 2.2)`, capped at
`MAX_PEERS_PER_ROOM`). Viewers beyond that are rejected with `uplimit` instead of joining
and degrading the whole room. This turns "the stream collapses for everyone" into "the last
viewer gets a clear message".

## 4. The bottleneck ladder, and how to break each rung for free

| # | Bottleneck | Breaks when | Free fix we can apply | Applied? |
|---|---|---|---|---|
| 1 | Render 15-minute sleep | 15 idle minutes | windowed keepalive from GitHub Actions (public repo = free minutes) | **yes** |
| 2 | Shared 750 h pool | hours exceed 750 | time-slice the always-on window; wake on demand at night | **yes** |
| 3 | Server memory | ~11k connections (extrapolated from 36 KB/conn) | shard across 2-3 free instances + room registry in Neon + pub/sub | not yet |
| 4 | Room cap | 5000 rooms | raise the cap, or expire idle rooms faster (`ROOM_EMPTY_MS=60s`) | **yes** |
| 5 | Host uplink | >10 viewers/host | simulcast + per-viewer bitrate clamp + admission control | **yes** |
| 6 | No TURN | symmetric NAT | obtain any credentialed TURN and set `TURN_URLS` - the server already advertises it to every client in the handshake | seam ready, no credentials |
| 7 | No SFU | need >10 viewers/host or many hosts | mediasoup/LiveKit on an Oracle Always Free A1 (4 ARM cores / 24 GB) - **but Render has no UDP ingress**, so the SFU needs its own box | seam ready, no box |
| 8 | Neon scale-to-zero | 5 idle minutes | keepalive also runs `SELECT 1` so the DB stays warm in the window | **yes** |

## 5. What will never be free - and why we do not pretend otherwise

- **A real SFU on Render.** WebRTC media needs UDP; Render web services expose HTTP/TLS
  only. mediasoup also does not fit in 512 MB. An SFU needs a real box (Oracle A1 is the
  standard free one) - and we hold no Oracle credentials in this account set.
- **Credentialed TURN.** We probed 10 public relays. Google, Cloudflare and Nextcloud STUN
  all answer; Cloudflare's `turn.cloudflare.com:3478` answers with **401 + nonce**, i.e. it
  demands long-term credentials we do not have. No relay gave us an allocation anonymously.
  Until one does, clients behind symmetric NAT cannot connect - no code can fix that.
- **Workers write access.** The Cloudflare account token cannot create Workers (error
  10405), so the edge keepalive lives in GitHub Actions instead. The Worker implementation is
  kept in `workers/auren-keepalive.js` and can be deployed the moment a token with
  *Workers Scripts: Edit* is available.

## 6. Roadmap, ordered by value per hour of work

1. **Now (done):** windowed keepalive, persisted edge heartbeat, per-viewer bitrate
   negotiation, uplink admission control, session resume, 60 s empty-room reaping.
2. **Next:** shard the signaling layer across 2 Render instances (room registry in Neon +
   Redis-style pub/sub + sticky sessions). Expected 2-3x the connections for 0 dollars,
   using the same shared 750 h pool.
3. **Next:** record to B2 automatically on room end (bucket exists, master key works via the
   native API) so a host's stream can be replayed without extra infrastructure.
4. **Next:** a browser client for the mobile bots (Insta/Tikgrapi) so the same
   `/ws` protocol can drive a stream from the phone.
5. **Later, if a box ever appears:** SFU mode per room - the mesh stays for small rooms,
   rooms above the peer threshold switch to an SFU endpoint behind the same signaling API.
