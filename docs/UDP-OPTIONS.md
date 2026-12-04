# Can UDP be added? (measured, not assumed)

## The measurement

We bound a **real UDP socket inside the deployed service** (dgram on the service port) and
sent datagrams at it from outside:

| Probe | Result |
|---|---|
| UDP socket inside the container | bound: true, port 10000 |
| datagram to auren-media.onrender.com:10000 | no response (timeout) |
| datagram to auren-media.onrender.com:443 | no response (timeout) |
| datagram to stream.gemi.name.ng:443 | no response (timeout) |
| service-side record of received datagrams | last: null - nothing arrived |

**Conclusion: UDP cannot be added to Render web services.** It is not a setting, a plan or
an env var - the platform terminates TLS and forwards HTTP only. The same applies to
Cloudflare Workers (no UDP in or out), Neon, B2 and GitHub Actions runners. Our account set
contains **no host with public UDP ingress**.

## What that costs us, and what it does not

Render free includes only **5 GB of outbound data per month**. That single number decides
the architecture:

- A **server-side media relay** (the server carries every viewer's video) would burn
  5 GB in roughly **90 minutes** of a single 100-viewer stream at 2 Mbps. Not viable.
- A **peer-to-peer mesh** keeps the video off the server entirely, so the 5 GB is spent
  only on JSON signalling - which is what we built, and it is why capacity reached
  3000 concurrent connections on 120 MB of RAM.

So the absence of UDP is not a defect in the current design - it is the reason the design
looks the way it does.

## The three real options

| Option | What it unlocks | Cost | Blocked by |
|---|---|---|---|
| **A. Oracle Always Free A1** (4 OCPU, 24 GB, 200 GB disk, **10 TB egress/mo**, public IPv4, full UDP) | a real SFU (one host -> dozens of viewers) **and** a real TURN relay | $0 | 15-minute account signup: credit card required (temporary authorisation hold, released in 3-5 days, never charged) |
| **B. Free TCP-only relay (WebCodecs over WebSocket)** | server-side fan-out without UDP | $0 software, but capped by Render's 5 GB egress | bandwidth - a demo-scale feature only, not a product |
| **C. Stay on the mesh** | what we have now, fully tested | $0 | one host's uplink (about 10 viewers at 2.5 Mbps) and symmetric-NAT viewers |

**Option A is the only one that changes the ceiling.** Everything needed is already wired:

- `scripts/provision-udp-box.sh` provisions coturn (TURN) and LiveKit (SFU) on a fresh box
  and prints the exact environment variables.
- The app reads `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `TURN_URLS`,
  `TURN_USERNAME` and `TURN_CREDENTIAL`.
- With those set, the join handshake advertises `mediaMode: "sfu"` plus a signed room
  token, and the client connects through the SFU instead of the mesh. With TURN set, every
  client receives the relay in its ICE configuration automatically.
- No code change is needed on either side after the box exists.

### Honest status of that path
The mesh path is **measured end to end** (real WebRTC peers, frames decoded, bytes on the
wire). The SFU path is **wired but not yet exercised** - it needs a box we do not have yet.
It degrades safely: if the SFU or the SDK is unreachable, the client logs the failure and
stays on the mesh.

## Why the alternatives were rejected

- **Cloudflare Spectrum** (the UDP proxy) is an Enterprise product - paid.
- **Cloudflare Tunnel** can publish TCP, but the browser needs TURN-over-TLS and the edge
  terminates TLS itself, so the origin would receive plain TURN-over-TCP; and coturn still
  needs real UDP sockets to relay media to clients.
- **GitHub Actions runners** have no public ingress.
- **Oracle A1** is the one free box with both UDP ingress and enough egress to be useful.
