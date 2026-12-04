# Auren Media - Streaming Core

Production backend for Auren Media: room management, WebSocket signaling, live
chat, auth, moderation, capacity metering, a **transport abstraction** with
automatic distribution selection, and a monitoring dashboard. Deployed and
running.

| | |
|---|---|
| Service | §srv-dc8t4nu1egvs73a3pt40§ (Render free, oregon, node 22) |
| URLs | https://auren-media.onrender.com  ·  https://stream.gemi.name.ng |
| API | https://auren-media.onrender.com/api/rooms |
| Dashboard | https://auren-media.onrender.com/dashboard.html |
| Benchmarks | https://braddock20.github.io/auren-media/ |
| Repo | https://github.com/Braddock20/auren-media (branch §main§) |
| Database | Neon project §aged-glade-65111600§, database §auren§, branch §production§ |
| Storage | Backblaze B2 account §39d485159360§, bucket §auren-recordings§ |
| Cost | **$0** - free tiers only |

## Read this first

| Document | What it answers |
|---|---|
| [DELIVERABLES.md](DELIVERABLES.md) | where every deliverable lives and how to verify it |
| [ARCHITECTURE.md](ARCHITECTURE.md) | how the system is put together |
| [TRANSPORT-INTERFACE.md](TRANSPORT-INTERFACE.md) | how the media transport is chosen and executed |
| [CAPACITY-REPORT.md](CAPACITY-REPORT.md) | what it actually does under load, measured |
| [DEPLOYMENT.md](DEPLOYMENT.md) | how to deploy it from zero |
| [MIGRATION-ROLLBACK.md](MIGRATION-ROLLBACK.md) | how to change or undo anything |
| [FAILURE-ANALYSIS.md](FAILURE-ANALYSIS.md) | the 27 failures that actually happened |
| [UDP-OPTIONS.md](UDP-OPTIONS.md) | why there is no UDP here and what to do about it |
| [STRATEGY.md](STRATEGY.md) | the zero cost arithmetic |
| [OPERATIONS.md](OPERATIONS.md) | keepalive, env vars, recovery |
| [TROUBLESHOOTING.md](TROUBLESHOOTING.md) | blank tile playbook |
| [API.md](API.md) | HTTP and WebSocket reference |

## What the system does

- **Rooms** with a host token, optional password, viewer and peer caps.
- **Signaling** over one WebSocket per peer: SDP and ICE relayed verbatim,
  presence, session resume, 60 s heartbeat, 64 KB payload cap.
- **Media** over WebRTC, peer to peer. The server never carries media.
- **Transport selection**: mesh for small rooms, **peer-assisted distribution**
  for larger rooms (relay peers re-publish the stream), SFU when one is
  configured. The server decides, the clients follow.
- **Adaptive bitrate** per viewer: the host clamps each peer's bitrate to
  70 % of that viewer's measured downlink.
- **Persistence** in Neon (7 product tables + transport audit trail +
  benchmark history), with an in-memory fallback.
- **Observability**: §/metrics§, §/api/stats§, a dashboard, a UDP capability
  probe, GitHub Actions monitoring and benchmarking, and a published results
  dashboard.

## Tests and benchmarks

§§§bash
node test/smoke.js                     # 21 functional checks against a running instance
node test/transport_test.js            # 20 policy and topology checks, no network
node test/media_verify.js              # proves that frames really arrive
node bench/bench.js --url https://auren-media.onrender.com --ladder 5,10,25,50,100
§§§

The benchmark uses **one real browser peer per viewer** over the real network.
Simulated connection counts are not accepted as evidence.
