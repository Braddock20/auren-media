# Operations

## Environment variables

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | no | 10000 | HTTP port (Render injects its own) |
| `DATABASE_URL` | **yes for persistence** | - | Neon **pooled** URI for database `auren`. Without it the app runs in memory mode |
| `JWT_SECRET` | **yes** | dev fallback | HS256 signing key for tokens |
| `B2_KEY_ID` / `B2_APPLICATION_KEY` | no | - | Backblaze B2 native API credentials (recordings) |
| `B2_BUCKET` | no | auren-recordings | bucket created on demand |
| `ICE_SERVERS` | no | Google + Cloudflare STUN | JSON array of `{urls}`; add TURN here |
| `MAX_ROOMS` | no | 2000 | concurrent rooms per instance |
| `MAX_VIEWERS_PER_ROOM` | no | 50 | viewers admitted per room |
| `MAX_PEERS_PER_ROOM` | no | 6 | mesh fan-out cap (peers per room) |
| `MAX_HOSTS_PER_ROOM` | no | 3 | simultaneous broadcasters per room |
| `ROOM_IDLE_MS` | no | 900000 | rooms with no peers are ended after 15 min |
| `MAX_BODY_BYTES` | no | 8000000 | upload ceiling (recordings) |

Secrets live in Render's env-var store and in the runtime secret store - never in the repo.
The repo contains **zero** credentials (verified by grep before publishing).

## Deploy

```bash
git add -A && git commit -m "..." && git push origin main
curl -s -X POST -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  -d '{"clearCache":"do_not_clear"}' \
  https://api.render.com/v1/services/srv-dc8t4nu1egvs73a3pt40/deploys
```

Note: the service was created through the Render API, and **the GitHub App is not linked to the
repo**, so `autoDeployTrigger: commit` does **not** fire. Deploys must be triggered explicitly
with the command above. Watch it with:

```bash
curl -s -H "Authorization: Bearer $RENDER_CLI_TOKEN" \
  https://api.render.com/v1/services/srv-dc8t4nu1egvs73a3pt40/deploys?limit=1
```

The Render API also silently drops `envVars` in the service-creation payload - set them with
`PUT /v1/services/{id}/env-vars` and confirm with `GET .../env-vars`.

## DNS / domain

```
stream.gemi.name.ng  CNAME  auren-media.onrender.com   (DNS-only, proxied=false)
```

DNS-only is deliberate: Cloudflare's proxy is fine for HTTP but a proxied long-lived WebSocket
adds an edge hop between the browser and Render. The Render custom domain
`cdm-dc8t5jeq1p3s73figcpg` was registered and verified against that CNAME.

## Monitoring

- Live dashboard: `https://auren-media.onrender.com/dashboard.html` - rooms, hosts, viewers,
  connections, RSS, CPU, 60-sample history, per-room utilization.
- Machine-readable: `GET /metrics`, `GET /api/stats`, `GET /health`.
- Server-side history: `infra_stats` rows every 30 s (rooms, hosts, viewers, connections,
  rss_mb, cpu_pct).

Alert on: `/health` not returning 200, `db:false` for > 5 min, `cpu_pct` > 80,
`rss_mb` > 400 (the box is 512 MB), or `connections` falling to 0 while traffic continues.

## Recovery procedures

| Symptom | Diagnosis | Action |
|---|---|---|
| Site returns 502/503 | Render instance asleep or restarting | wait ~60 s for the cold start, then re-check `/health`; the client reconnects automatically |
| `/health` shows `db:false` | Neon unreachable or the branch is suspended | Neon scales to zero after 5 min idle and wakes on the next query - retry once. If it stays false, check the pooled URI and the Neon branch status |
| Clients stuck "reconnecting" | instance sleeping between bursts, or an expired deploy | check deploy status; the client backs off 1 s -> 8 s and re-joins |
| Room list empty after a redeploy | in-memory room map is lost on restart | expected - rooms are process-local; Neon keeps the history. Clients re-create or re-join |
| A viewer cannot see the host | STUN blocked / symmetric NAT | add a TURN server to `ICE_SERVERS`; without TURN only host-reflexive and server-reflexive candidates work |
| `room_full` / `peer_limit` | room caps reached | raise `MAX_VIEWERS_PER_ROOM` / `MAX_PEERS_PER_ROOM` or split the room; the mesh fan-out cap is the real limit |
| Recordings return 503 | B2 unreachable or R2-style auth problem | the master key only works on the native B2 API - confirm `B2_KEY_ID`/`B2_APPLICATION_KEY`; live streaming is unaffected |
| `error: 10042` from Cloudflare | R2 is not enabled on the account | enable R2 in the Cloudflare dashboard (billing) - not required for streaming |

## Scaling beyond one instance

The app is stateless apart from the in-memory room map. To run several instances:

1. Move the room registry to Neon (or Redis) and use it as the authoritative store.
2. Replace the in-process broadcast with a pub/sub channel so a signal can cross instances.
3. Add sticky sessions per room id so all peers of a room land on one instance.

## Uptime: the keepalive (and why it has a window)

Render free instances sleep after 15 idle minutes, and the 750 free instance-hours are
**shared per workspace** - this workspace runs three free services. Keeping the streaming
core alive 24/7 would spend 720 of those 750 hours and starve the Instagram and TikTok
bots, so the keepalive is deliberately windowed:

| Window | Behaviour |
|---|---|
| 07:00-23:00 Europe/Moscow | GitHub Actions pings /api/keepalive every 10 minutes -> the instance never sleeps and Neon stays awake (its SELECT 1 keeps the branch hot) |
| 23:00-07:00 | no pings -> the instance sleeps and uses 0 instance-hours; the next user request wakes it (30-75 s cold start) and the client reconnects automatically |

Changing the window is one edit in .github/workflows/keepalive.yml
(ALWAYS_ON_UTC_START / ALWAYS_ON_UTC_END / TZ_OFFSET_MIN). Force a ping at any time:

~~~bash
curl -s -X POST -H "Authorization: Bearer $GITHUB_TOKEN" -H 'Accept: application/vnd.github+json' \
  https://api.github.com/repos/Braddock20/auren-media/actions/workflows/keepalive.yml/dispatches \
  -d '{"ref":"main","inputs":{"force":"true"}}'
~~~

The heartbeat is written to Neon (edge_heartbeat) so it survives a redeploy, and the
dashboard shows its age. A stale heartbeat means the keepalive itself stopped.

A Cloudflare Worker version of the same logic is in workers/auren-keepalive.js; it could
not be deployed because the account API token cannot create Workers (error 10405 - it needs
a token with Workers Scripts: Edit).

## New environment variables (v2)

| Variable | Default | Purpose |
|---|---|---|
| ROOM_EMPTY_MS | 60000 | rooms with no peers are ended after this long, freeing the room cap |
| MAX_UPLOAD_MBPS | 2.2 | per-viewer bitrate assumed when computing a host's viewer capacity |
| UPLINK_LIMIT_FLOOR | 2 | minimum viewers when uplink admission control is enabled |
| TURN_URLS | - | comma-separated TURN URLs; advertised to every client in the handshake |
| TURN_USERNAME / TURN_CREDENTIAL | - | TURN long-term credentials |
