# Deliverables index

The "Transport & Distribution Engineering Specification" asks for ten
deliverables. This is where each one lives and how to verify it.

| # | Deliverable | Where | How to verify |
|---|---|---|---|
| 1 | Architecture documentation | §docs/ARCHITECTURE.md§ | module map, runtime topology, distribution strategy, data model |
| 2 | Transport interface specifications | §docs/TRANSPORT-INTERFACE.md§ | plan, topology, client interface, env seams, how to add a transport |
| 3 | Working implementation | §src/§, §public/§ | live at https://auren-media.onrender.com and https://stream.gemi.name.ng |
| 4 | Database migrations where required | §migrations/001_init.sql§, §002_edge.sql§, §003_transport.sql§ | §npm run migrate§ (idempotent, applied at start up) |
| 5 | Automated tests | §test/smoke.js§ (21), §test/transport_test.js§ (20), §test/media_verify.js§, §test/media_failure.js§, §test/load.js§, §test/sustain.js§, §test/ws_duration.js§ | §node test/smoke.js§, §node test/transport_test.js§ |
| 6 | Real-network benchmark scripts | §bench/bench.js§ | one real Chromium peer per viewer; §--ladder 5,10,25,50,100§ |
| 7 | Infrastructure deployment instructions | §docs/DEPLOYMENT.md§ | every service, every env var, every command |
| 8 | Capacity and cost report | §docs/CAPACITY-REPORT.md§ | measured numbers with the method behind each one |
| 9 | Failure analysis | §docs/FAILURE-ANALYSIS.md§ | 27 reproduced failures with cause, fix and guard |
| 10 | Migration and rollback instructions | §docs/MIGRATION-ROLLBACK.md§ | mesh to peer-assist to SFU, schema rollback, deploy rollback |

## Supporting documents

| Document | Purpose |
|---|---|
| §docs/STRATEGY.md§ | the zero cost arithmetic and the bottleneck ladder |
| §docs/UDP-OPTIONS.md§ | the measured UDP situation and the three real options |
| §docs/OPERATIONS.md§ | keepalive, environment variables, recovery |
| §docs/TROUBLESHOOTING.md§ | blank tile playbook |
| §docs/STREAM-LIMITS.md§ | what the current infrastructure can and cannot do |
| §docs/API.md§ | HTTP and WebSocket reference |
| §docs/ENGINEERING-LOG.md§ | chronological log of what was tried and measured |
| §docs/README.md§ | index of the whole documentation set |

## The published proof

| Artifact | Where |
|---|---|
| Benchmark results (live) | https://braddock20.github.io/auren-media/ |
| Benchmark history | repository §bench/results/§ and the workflow artifacts |
| Daily benchmark | GitHub Actions §auren-benchmark§, 03:17 UTC |
| Incident log | GitHub Issues, opened automatically by §auren-monitor§ |
| Source | https://github.com/Braddock20/auren-media |
| Release artifact | GitHub Release §v3.2.0§ (the deployable project) |

## The one thing that cannot be delivered on this infrastructure

A **server side SFU**. It needs UDP ingress and more than 5 GB of monthly
egress; Render has neither. The system is built so that adding one is a
configuration change (§LIVEKIT_*§), not a rewrite, and §scripts/provision-udp-box.sh§
provisions it on a free Oracle A1 box. Every other requirement of the
specification is implemented and measured.
