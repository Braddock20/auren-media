# Capacity report - Auren Media

All numbers below were **measured against the running production service**
(`https://auren-media.onrender.com`, Render free tier, Oregon, Node 22, 512 MB / 0.1 CPU)
on 2026-12-03. Theoretical numbers are labelled as such. Nothing here is projected from
marketing claims; where a limit is configuration, it is stated as configuration.

## 1. What was measured, and how

| Test | Tool | Scenario | Result |
|---|---|---|---|
| Functional | `test/smoke.js` | 21 checks: auth, rooms, WS join, chat relay, signal relay, private-room password, bad host token, moderation, end room, metrics | **21/21 passed** |
| Signaling ramp | `test/load.js` | 60 clients / 5 rooms | **60/60 joined**, 0 rejected, 0 errors, **710 ms** wall |
| Signaling ramp | `test/load.js` | 300 clients / 60 rooms | **300/300 joined**, 0 rejected, 0 errors, **3.4 s** wall |
| Sustained | `test/sustain.js` | 500 clients / 100 rooms, **90 s** hold | **499/500 joined** (1 transient error), **0 disconnects**, RSS 101.9 MB, CPU 2.5% |
| Sustained | `test/sustain.js` | 1500 clients / 300 rooms, 45 s hold | **1500/1500 joined**, 0 errors, RSS 93 MB, CPU 2.9% |
| Sustained | `test/sustain.js` | 3000 clients / 400 rooms, 30 s hold | **2999/3000 joined** (1 transient error), 0 disconnects, **peak RSS 121.5 MB, peak CPU 3.3%** |
| Room creation | `test/sustain.js` | 800 rooms in one run | node reached **922 live rooms**, stayed healthy, RSS 112 MB |
| **Media (real WebRTC)** | `test/load.js --media` | 1 host + 5 viewers, headless Chromium, **through the public internet** | **5/5 peer connections connected**, server: 1 host, 5 viewers, RSS 78.9 MB, CPU 1.7% |
| Media (local) | same | 1 host + 4 viewers | 4/4 peer connections connected |

Client-side note: during the 3000-client run one `GET /metrics` fetch timed out at t=10 s
while the rest of the samples returned normally - the HTTP path stalls briefly under peak
connection churn. WebSocket traffic was unaffected (0 disconnects).

## 2. Direct answers

**How many rooms can operate simultaneously?**
Verified **922 live rooms on one instance** (created in a single run, all healthy). Configured
ceiling `MAX_ROOMS` was raised from 2000 to **5000** after the measurement showed 922 rooms
cost only ~112 MB. Rooms are cheap; participants are what cost.

**How many hosts can broadcast simultaneously?**
Configured **3 hosts per room** (`MAX_HOSTS_PER_ROOM`). Across rooms: 3 x rooms, e.g. 300
rooms = 900 simultaneous broadcasters, at the signaling layer. *Media-layer* hosts are limited
by the uplink of each host, not by the server.

**How many viewers can watch simultaneously?**
- Signaling layer, **measured**: **2999 concurrent viewers** (3000-client sustained run) and
  1500 concurrent for 45 s with zero disconnects.
- Media layer, **measured**: **5 viewers on one host, end-to-end over the internet**, all five
  WebRTC peer connections in state `connected`.
- Media layer, *theoretical* (not measured - depends on the host's uplink, not on us): a host
  with 25 Mbps of upload serves ~10 viewers at the 2.5 Mbps top simulcast layer; with
  simulcast, weak viewers pull the 300 kbps layer instead, so the practical ceiling per host
  is set by the host's bandwidth, roughly 8-12 viewers.

**What is the maximum tested concurrent capacity?**
**2999 concurrent WebSocket connections across 400 rooms, sustained 30 s, zero disconnects**,
on a single $0 Render free instance (peak RSS 121.5 MB of 512 MB, peak CPU 3.3%).
The longest hold tested is 90 s at 499 connections.

**What is the first bottleneck?**
Two different answers for the two layers:
1. **Media: the broadcaster's uplink bandwidth.** The server is not in the video path at all
   (mesh). Every additional viewer adds the host's outbound bitrate. The first bottleneck a
   user would hit is "the host's connection is saturated", not "the server is busy".
2. **Signaling: server memory.** At 2999 connections the process holds 121.5 MB of the 512 MB
   budget, and CPU sits at 3.3% of one core. Memory - not CPU - is what runs out first, and
   the room counter (5000) is the next hard stop.

**Which component limits scaling?**
- The **single Render free instance**: 1 instance per service, 0.1 CPU, 512 MB, and it sleeps
  after 15 idle minutes. CPU is nearly idle at 3.3%, so memory and the room cap bind first.
- For media: **the absence of an SFU** and **the absence of a TURN server**. No free provider
  issues relay credentials, so symmetric-NAT clients cannot connect at all, and no free SFU
  fits in 512 MB.
- **Neon** is not a bottleneck for this workload (100 CU-h/month against a load that costs
  ~1% CPU), and **B2** never carries live media.

**How can capacity be increased without spending money?**
1. **More Render free instances.** The workspace has 750 instance-hours/month, so 2-3
   concurrent instances are affordable. The app is already stateless except for the in-memory
   room map: move the room registry to Neon, add a pub/sub channel for cross-instance
   broadcasts, and route a room's peers to one instance. That lifts the memory ceiling
   roughly linearly.
2. **A real SFU on Oracle Always Free** (4 Ampere A1 cores / 24 GB, ARM) running mediasoup or
   LiveKit. This removes the host-uplink bottleneck and turns one host into dozens of viewers.
   The seam exists (`ICE_SERVERS` + the room media-mode field) - no rewrite needed. It is
   not done here because no Oracle credentials are available in this account set.
3. **A free TURN server** for symmetric NAT. Coturn on the same Oracle box, or a Cloudflare
   TURN allocation once an account is eligible.
4. **Raise the room caps** (`MAX_PEERS_PER_ROOM`, `MAX_VIEWERS_PER_ROOM`) - but the mesh
   fan-out must rise with them, and the host's uplink is what actually breaks.
5. **Enable Cloudflare R2** (dashboard, billing) so recordings leave the app entirely, and
   **add a Cloudflare Worker** as an edge health probe - 100k requests/day free.

## 3. Honest boundaries of these results

- The media test ran **headless Chromium with fake devices** from this sandbox against the
  public URL. It proves the signaling path, the ICE negotiation, the simulcast parameter
  application and the mesh fan-out work end-to-end over the internet. It does **not** prove
  behaviour with real camera hardware, real codecs, or real-world NAT topologies.
- The viewer counts for *media* are host-uplink dependent. The signaling figures are the ones
  that reflect what this infrastructure can carry.
- Long-duration endurance was tested to 90 s, not to hours. Render's 15-minute spin-down and
  the Neon 5-minute scale-to-zero are known behaviours, not measured endurance.
- Sustained runs of 1500+ connections were executed from one sandbox, so the client itself may
  have been a partial constraint on the 3000-client run.

---

# v2 - measured after the free-tier optimisation pass (2026-12-04)

The v2 build adds: windowed keepalive, persisted edge heartbeat, per-viewer bitrate
negotiation, opt-in uplink admission control, session resume, 60 s empty-room reaping,
60 s heartbeat (was 25 s), 64 KB WS payload cap, and an instantaneous CPU metric
(v1 reported a lifetime average, which made cross-run comparison meaningless).

| Test | Result |
|---|---|
| Sustained signaling, 3000 clients / 400 rooms, 30 s | **3000/3000 joined, 0 errors, 0 disconnects** |
| Peak memory at 3000 connections | **119.7 MB** of the 512 MB budget (v1: 121.5 MB) |
| Peak CPU at 3000 connections | **14.8 % of one core during the connect burst**, settling to **0.1-0.3 % at steady state** |
| **Media path, 1 host + 5 viewers over the internet** | **5/5 peer connections in state connected** (re-verified after the uplink-admission fix) |
| Session resume | reconnect with the issued token returns **the same peer id** - identity survives a drop |
| Cold start after a 15-minute sleep | 0.2 s when warm, 30-75 s when the instance was asleep |
| Edge keepalive | GitHub Actions job succeeds every 10 min; heartbeat persisted in Neon and visible on the dashboard |

**What changed in the numbers, and why.** Memory barely moved (119.7 vs 121.5 MB) because the
per-connection cost is dominated by the WebSocket buffers, not by our bookkeeping. The real
wins are elsewhere:

- **Uptime.** v1 slept 15 minutes after every quiet patch. v2 stays awake 07:00-23:00 MSK
  (480 h/month of the shared 750 h pool) and wakes on demand outside it.
- **Bandwidth per viewer.** Each viewer now reports its own downlink; the host clamps *that
  peer's* bitrate to 70 % of it. A weak viewer no longer forces the host to push 2.5 Mbps.
- **Admission control (opt-in).** A host that measured 0 Mbps is no longer mistaken for a
  one-viewer host - that was a v2 regression we caught and fixed during testing. The cap now
  applies only when the host enables it, and only after a real uplink measurement.
- **CPU honesty.** The metric is now instantaneous, so the dashboard shows the connect burst
  (14.8 %) separately from the steady state (0.1-0.3 %).

**Capacity verdict, unchanged and now better founded:**

| Layer | Measured maximum | First bottleneck |
|---|---|---|
| Signaling | **3000 concurrent connections** in 400 rooms, sustained, zero disconnects | server memory (~36 KB/connection -> ~11k extrapolated), then the room cap |
| Media | **5 viewers on one host**, end-to-end, over the public internet | the host's uplink bandwidth - not the server |
