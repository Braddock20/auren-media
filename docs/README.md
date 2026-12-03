# Auren Media - Streaming Core

Production backend for Auren Media: room management, WebSocket signaling, live chat,
auth, moderation, capacity metering and a monitoring dashboard. Deployed and running.

| | |
|---|---|
| Service | `srv-dc8t4nu1egvs73a3pt40` (Render free, oregon, node 22) |
| URLs | https://auren-media.onrender.com  ·  https://stream.gemi.name.ng |
| API | https://auren-media.onrender.com/api/rooms |
| Dashboard | https://auren-media.onrender.com/dashboard.html |
| Repo | https://github.com/Braddock20/auren-media (branch `main`) |
| Database | Neon project `aged-glade-65111600`, database `auren`, branch `production` |
| Storage | Backblaze B2 account `39d485159360`, bucket `auren-recordings` (created on first upload) |
| Cost | **$0** - free tiers only |

## Deliverable map

| # | Deliverable | Where |
|---|---|---|
| 1 | Infrastructure audit | [INFRASTRUCTURE-AUDIT.md](INFRASTRUCTURE-AUDIT.md) |
| 2 | Architecture diagram | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 3 | Provider comparison | [INFRASTRUCTURE-AUDIT.md](INFRASTRUCTURE-AUDIT.md) (table) + [ARCHITECTURE.md](ARCHITECTURE.md) (media path) |
| 4 | Backend source | `src/` (index.js, store.js, db.js), `public/` (client + dashboard) |
| 5 | Schema + migrations | `migrations/001_init.sql` (7 tables, indexed) |
| 6 | Deployment config | Render service definition + `render.yaml`, GitHub repo |
| 7 | Env var documentation | [OPERATIONS.md](OPERATIONS.md) |
| 8 | API documentation | [API.md](API.md) |
| 9 | Streaming connection docs | [API.md](API.md) (WebSocket protocol) |
| 10 | Automated test scripts | `test/smoke.js` (21 functional checks), `test/load.js` (signaling + WebRTC), `test/sustain.js` (sustained) |
| 11 | Load-testing reports | [CAPACITY-REPORT.md](CAPACITY-REPORT.md) + `docs/*-report.json` |
| 12 | Monitoring dashboard | `/dashboard.html` (live) + `/metrics`, `/api/stats` |
| 13 | Recovery procedures | [OPERATIONS.md](OPERATIONS.md) |
| 14 | Deployment instructions | [OPERATIONS.md](OPERATIONS.md) |
| 15 | Final capacity report | [CAPACITY-REPORT.md](CAPACITY-REPORT.md) |

## Component layout

```
browser (public/index.html + app.js)          dashboard (public/dashboard.html)
   |  WSS /ws  (signal, chat, presence)            |  GET /metrics, /api/stats
   v                                               v
+----------------------------------------------------------+
| Render free web service  (node 22, 1 vCPU, 512 MB)     |
|  src/index.js : HTTP API + WS signaling + chat + auth  |
|  src/store.js  : Neon-backed state, memory fallback    |
|  src/db.js     : pg pool (5 conns) + migration runner  |
|  workers       : stats sampler (30s), room reaper (30s)|
+---------------------------+---------------------------+
   | pg (pooled)             | B2 native API (recordings)
   v                         v
Neon Postgres "auren"      Backblaze B2 "auren-recordings"
                            (media never traverses storage)
