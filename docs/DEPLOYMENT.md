# Infrastructure deployment instructions

Everything here runs on free tiers and is reproducible from a clean account.
Total cost: **$0**. No payment method is required anywhere.

## 0. What is deployed where

| Component | Service | Identifier | Public address |
|---|---|---|---|
| Backend + signaling | Render free (Oregon) | `srv-dc8t4nu1egvs73a3pt40` | https://auren-media.onrender.com |
| Custom domain | Cloudflare DNS (CNAME, DNS only) | zone `gemi.name.ng` | https://stream.gemi.name.ng |
| Database | Neon free | project `aged-glade-65111600`, db `auren` | pooled `DATABASE_URL` |
| Recordings | Backblaze B2 | bucket `auren-recordings` | native API only |
| Scheduled work | GitHub Actions | repo `Braddock20/auren-media` | - |
| Benchmark dashboard | GitHub Pages | build type `workflow` | https://braddock20.github.io/auren-media/ |
| Incident log | GitHub Issues | same repo | - |
| Source | GitHub | `Braddock20/auren-media` (public) | - |

> The repository must be **public**: Render's API cannot fetch a private
> repository, so a private repo silently produces a service that never deploys.

## 1. From zero

### 1.1 Repository

```bash
git clone https://github.com/Braddock20/auren-media.git
cd auren-media
npm ci --no-audit --no-fund
npm start            # http://127.0.0.1:10000
```

Without `DATABASE_URL` the service starts in memory mode. Everything except
persistence works, which is what the test suites use.

### 1.2 Database (Neon)

1. Create a Neon project and a branch, database `auren`.
2. Copy the **pooled** connection string into `DATABASE_URL`.
3. Apply the migrations:

```bash
DATABASE_URL='postgresql://...' npm run migrate
```

Migrations are idempotent SQL files in `migrations/` and are also applied
automatically at start up, in file name order:

| File | Adds |
|---|---|
| `001_init.sql` | users, rooms, participants, chat, moderation, infra_stats |
| `002_edge.sql` | edge_heartbeat |
| `003_transport.sql` | transport_events, benchmark_runs |

### 1.3 Backend (Render)

```bash
curl -s -X POST -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  -d '{
    "ownerId": "<workspace id>",
    "type": "web_service",
    "name": "auren-media",
    "serviceDetails": {
      "plan": "free",
      "region": "oregon",
      "env": "node",
      "envSpecificDetails": { "nodeVersion": "22.x", "buildCommand": "npm ci", "startCommand": "npm start" }
    }
  }' https://api.render.com/v1/services
```

Then set the environment variables (**not** in the create body - they are
silently dropped there):

```bash
curl -s -X PUT -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  --data-binary @env-vars.json \
  https://api.render.com/v1/services/<service-id>/env-vars
```

### 1.4 Environment variables

| Variable | Value used in production | Purpose |
|---|---|---|
| `DATABASE_URL` | Neon pooled URI | persistent state |
| `JWT_SECRET` | random 64 hex | session tokens |
| `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_BUCKET` | `auren-recordings` | optional recording storage |
| `ICE_SERVERS` | Google + Cloudflare STUN | candidate gathering |
| `MAX_ROOMS` | 5000 | room admission |
| `MAX_VIEWERS_PER_ROOM` | 50 | default viewer cap for a new room |
| `MAX_PEERS_PER_ROOM` | 6 | default peer cap for a new room |
| `MAX_HOSTS_PER_ROOM` | 3 | broadcasters per room |
| `ROOM_IDLE_MS` | 300000 | room idle reaper |
| `MESH_MAX_PEERS` | 6 | mesh to peer-assist threshold |
| `RELAY_MIN_UPLINK_MBPS` | 8 | absolute relay threshold |
| `RELAY_MAX_VIEWERS` | 12 | viewers per relay |
| `RELAY_MAX_COUNT` | 8 | relays per room |
| `NODE_VERSION` | 22.x | runtime |

Optional, only needed for the SFU / TURN paths: `LIVEKIT_URL`,
`LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `TURN_URLS`, `TURN_USERNAME`,
`TURN_CREDENTIAL`, `BENCH_TOKEN`.

### 1.5 Deploy

```bash
curl -s -X POST -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  -d '{"clearCache":"do_not_clear"}' \
  https://api.render.com/v1/services/<service-id>/deploys
```

**Render's `autoDeployTrigger: commit` does not fire** without a GitHub App
link, so every deploy is posted manually.

### 1.6 Custom domain (Cloudflare)

```bash
curl -s -X POST -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
  -d '{"type":"CNAME","name":"stream","content":"auren-media.onrender.com","proxied":false,"ttl":1}' \
  https://api.cloudflare.com/client/v4/zones/<zone-id>/dns_records
```

The record is **DNS only** (not proxied). A proxied record would terminate
TLS at Cloudflare and break the WebSocket upgrade path we depend on.

### 1.7 GitHub as the operations plane

| Workflow | Schedule | What it does |
|---|---|---|
| `.github/workflows/keepalive.yml` | every 10 min | pings the service between 07:00 and 23:00 MSK so the instance stays awake |
| `.github/workflows/bench.yml` | 03:17 nightly + manual | runs the real viewer ladder, stores an artifact, commits the results, deploys the Pages dashboard |
| `.github/workflows/monitor.yml` | every 20 min | health probe; opens or comments a GitHub Issue when the service is down, closes it on recovery |

Manual benchmark run:

```bash
curl -s -X POST -H "Authorization: Bearer $GITHUB_TOKEN" -H 'Content-Type: application/json' \
  -d '{"ref":"main","inputs":{"ladder":"5,10,25,50,100","settle":"10"}}' \
  https://api.github.com/repos/Braddock20/auren-media/actions/workflows/bench.yml/dispatches
```

## 2. Routine operations

### Keep the instance awake

Render free sleeps after 15 idle minutes and the 750 free instance hours are
**shared per workspace** with the other free services, so a 24/7 keepalive
would starve them. Three layers keep a broadcast alive without that:

1. the Actions keepalive inside the 07:00-23:00 MSK window,
2. the server pings its own public URL every 5 minutes while any room has peers,
3. the browser pings `/api/ping` every 5 minutes while a viewer is watching.

Outside the window the service sleeps and wakes on demand (30-75 s cold start);
the client reconnects with a 1 s to 8 s backoff.

### Scale a room

A room created through the API may request its own caps:

```bash
curl -s -X POST -H "Authorization: Bearer <user token>" -H 'Content-Type: application/json' \
  -d '{"title":"big","maxViewers":120,"maxPeers":100}' https://auren-media.onrender.com/api/rooms
```

The transport policy then decides how the room is actually served (mesh,
peer-assist or SFU) and the clients follow the topology the server publishes.

## 3. Adding the UDP box (optional, the only path to an SFU)

Render has no UDP ingress and 5 GB of egress per month, so a real SFU cannot
run there. The zero cost option is an Oracle Always Free A1 instance
(4 OCPU, 24 GB, 200 GB disk, 10 TB egress, public IPv4, full UDP). Signup needs
a card; the temporary hold is released in 3-5 days and is never charged.

Once the box exists:

```bash
scripts/provision-udp-box.sh            # installs coturn + LiveKit, prints the env vars
```

Paste the printed values into the Render environment:

```
LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
TURN_URLS, TURN_USERNAME, TURN_CREDENTIAL
```

No code change is needed: the application mints the SFU token and the clients
switch to the SFU transport, with the mesh as the automatic fallback.

## 4. Verification checklist after a deploy

```bash
curl -s https://auren-media.onrender.com/health          # {"ok":true,...,"db":true}
curl -s https://auren-media.onrender.com/metrics         # rooms, connections, rss_mb, cpu_pct
curl -s https://auren-media.onrender.com/api/udp-probe   # bound:true
node test/smoke.js            # 21 functional checks
node test/transport_test.js   # 20 policy and topology checks
node bench/bench.js --url https://auren-media.onrender.com --ladder 5,10
```

The Pages dashboard and the Actions history are the published proof that the
benchmark pipeline works end to end.
