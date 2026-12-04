# Migration and rollback instructions

Two kinds of migration are described here: **infrastructure migrations** (how
the service is deployed and how to undo it) and **transport migrations** (how
the media path is moved from mesh to peer-assist to an SFU without touching the
application).

## 1. Transport migration

The application layer (rooms, identity, chat, moderation, recordings) does not
change between any of these steps. That is the point of the transport
abstraction, and it is what makes these migrations reversible in seconds.

### 1.1 mesh to peer-assist

**Automatic, no action.** When a room grows past `MESH_MAX_PEERS` the policy
returns a peer-assist plan, the server publishes the new topology, and the
clients reconcile. To change the threshold:

```bash
# change MESH_MAX_PEERS, then:
curl -s -X PUT -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  --data-binary @env-vars.json https://api.render.com/v1/services/<id>/env-vars
curl -s -X POST -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  -d '{"clearCache":"do_not_clear"}' https://api.render.com/v1/services/<id>/deploys
```

Rollback: restore the previous value and redeploy. Existing rooms keep their
current topology until the next join or network update, then they follow the
policy again.

### 1.2 peer-assist to SFU

**Forward migration (add the SFU, keep the fallback):**

1. provision the UDP box (`scripts/provision-udp-box.sh`),
2. set `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`,
3. redeploy.

`selectPlan()` returns `sfu` as soon as the SFU is configured, every client
receives `mediaMode:'sfu'` and a signed room token in the `joined` message,
and the client connects to the SFU. **If the SFU or its SDK is unreachable the
client falls back to the mesh automatically** and the room keeps working.

**Rollback:** unset the three `LIVEKIT_*` variables and redeploy. The plan
returns to peer-assist or mesh on the next join. No data migration is involved
because no data lives in the transport.

### 1.3 Adding TURN (symmetric NAT support)

Set `TURN_URLS`, `TURN_USERNAME` and `TURN_CREDENTIAL`. Every client
receives the TURN server in `iceServers` in the `joined` message, so no
client change and no redeploy of the clients is needed. Rollback is the same
operation in reverse.

### 1.4 Switching the signalling to a different host

The service is stateless apart from the in-memory room map. A second instance
can be started and the DNS record (or the Render custom domain) can be moved.
Because `room.hostToken` and the session token live in the room, a client that
reconnects to the new instance with `&peer=&session=` resumes its identity.
A rolling switch therefore looks like:

1. deploy the new instance,
2. point the custom domain at it,
3. keep the old instance alive for one idle reaper cycle (`ROOM_IDLE_MS`).

## 2. Database migrations

Migrations live in `migrations/` and are applied in file name order by
`src/migrate.js` at start up. They are written to be **idempotent**
(`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`), so applying
them twice is harmless.

```bash
DATABASE_URL='postgresql://...' npm run migrate
```

| Migration | Tables | Rollback |
|---|---|---|
| `001_init.sql` | users, rooms, participants, chat_messages, moderation_log, infra_stats | no drop - the product needs them |
| `002_edge.sql` | edge_heartbeat | `DROP TABLE edge_heartbeat;` (loses only the last known edge state) |
| `003_transport.sql` | transport_events, benchmark_runs | `DROP TABLE transport_events, benchmark_runs;` (loses the audit trail only) |

The service **runs without a database** (memory mode). If a migration fails the
application still starts and says so in `/health` (`"db":false`). The
migration therefore never blocks a deploy.

### Rolling back a schema change

1. write the inverse migration as a new numbered file (`004_*.sql`),
2. apply it manually:
   ```bash
   psql "$DATABASE_URL" -f migrations/004_rollback_transport_events.sql
   ```
3. deploy the code that matches the rolled back schema.

Never edit an applied migration file: the service applies every file on every
start up, so an edited file would be replayed with different content.

## 3. Application rollback

### 3.1 Roll back a deploy

```bash
# list deploys, newest first
curl -s -H "Authorization: Bearer $RENDER_CLI_TOKEN" \
  https://api.render.com/v1/services/<id>/deploys?limit=10

# roll back to a specific deploy
curl -s -X POST -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  -d '{"deployId":"dep-xxxx","clearCache":"do_not_clear"}' \
  https://api.render.com/v1/services/<id>/rollback
```

### 3.2 Roll back the code

```bash
git log --oneline
git revert <commit>          # keeps history, produces a new commit
git push origin main
curl -s -X POST -H "Authorization: Bearer $RENDER_CLI_TOKEN" -H 'Content-Type: application/json' \
  -d '{"clearCache":"do_not_clear"}' https://api.render.com/v1/services/<id>/deploys
```

Because the client is served by the same instance, a rollback is atomic for
both the API and the web client.

### 3.3 Known safe rollback points

| Change | Rollback |
|---|---|
| transport topology (mesh/peer-assist) | automatic - the server recomputes on the next join |
| SFU mode | unset `LIVEKIT_*`, redeploy |
| TURN | unset `TURN_*`, redeploy |
| new database table | drop the table, the code tolerates its absence |
| keepalive window | change `ALWAYS_ON_UTC_START` / `ALWAYS_ON_UTC_END` in the workflow |
| client UI | the previous commit's `public/` directory |

## 4. Incident rollback checklist

1. **Is the service up?** `curl -s https://auren-media.onrender.com/health`
2. **Did the last deploy break it?** `GET /v1/services/<id>/deploys` - roll
   back to the last `live` deploy.
3. **Is the database reachable?** `"db":false` in `/health` means the service
   is in memory mode; check `DATABASE_URL` and Neon.
4. **Is it the free tier?** If the shared 750 hours are exhausted the instance
   is stopped. The Actions keepalive with `force: true` restarts it.
5. **Is it a media problem, not a server problem?** Open the room in two
   browsers and run the built in **test network** button. `srflx` candidates
   mean the network path is fine; only `host` candidates mean UDP is blocked
   and a TURN relay is required.
6. **Record it.** The monitor workflow opens a GitHub Issue automatically; add
   the analysis there so the failure log stays complete.
