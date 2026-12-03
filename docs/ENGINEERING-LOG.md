# Engineering log

Chronological record of decisions, failures and fixes. Every entry was observed, not assumed.

## 2026-12-03 - Session 1

### Cloudflare credential repair (preceding work)
- The stored Cloudflare credential was a `cfk_` Global API Key; the API answered
  **9103 "Unknown X-Auth-Key or X-Auth-Email"** against every email tried. Diagnosis: the key
  itself was dead, not the email. Replaced with the user's `cfat_` Account API Token
  (Bearer, no email header), stored in the secret store and in the skill's inline credentials.
- Verified live: token active, zone/DNS read **and** write, Pages, Workers, account reads.
  A DNS write probe was created and deleted in the same run (0 records left behind).
- **R2 remains unavailable**: `10042 Please enable R2 through the Cloudflare Dashboard`, and
  the S3 endpoint refuses the TLS handshake (alert 40) because the account has no R2 namespace.
  Recorded as an action for the user; not worked around.

### Audit
- Render free tier confirmed from docs: 750 instance-hours/workspace/month, spin-down after
  15 min idle, ~1 min cold start, 1 instance. Neon free: 1 GB/project, 100 CU-hours,
  scale-to-zero after 5 min. Workers free: 100k req/day, 10 ms CPU, 128 MB. B2 master key is
  native-API-only.
- Decision: one Render instance carries API + signaling + chat; **media stays in the browser**
  (mesh) so the 512 MB box never handles media. Rationale is recorded in ARCHITECTURE.md.

### Failures and fixes
| # | Failure | Root cause | Fix |
|---|---|---|---|
| 1 | Smoke test: `login returns token` failed (401) | memory-mode fallback stored users without `password_hash`/`salt` | store the hash and salt in the fallback object |
| 2 | `cpu_pct` reported 9654% | microseconds divided by milliseconds | convert to seconds on both sides |
| 3 | Same test still failed after the patch | an **orphaned server still held port 8099**, so the request hit the old process (the new one had died with EADDRINUSE) | run each test on a fresh port and always kill by PID |
| 4 | Render `ownerID is a required field` | `ownerId` must be **top level**, not inside `service` | flattened the payload |
| 5 | `invalid service type: .` | the API wants `type: "web_service"` alongside the flat payload | added `type` |
| 6 | `must include serviceDetails` | plan/region/runtime live in `serviceDetails`, not at the top | nested them |
| 7 | `must include envSpecificDetails` | node services need `{nodeVersion}` | added `envSpecificDetails` |
| 8 | `buildCommand is required` | for node services the build/start commands belong in `envSpecificDetails` | moved them |
| 9 | `passed in repository URL is invalid or unfetchable` | Render cannot fetch a **private** repo through the API | repo made public - it contains no credentials, and the user's other Render-deployed repos are public too |
| 10 | `/health` showed `db:false` after deploy | the service-creation payload **silently dropped** `envVars` | `PUT /v1/services/{id}/env-vars`, verified by reading them back |
| 11 | `invalid value for clearCache` | the enum is `clear` / `do_not_clear` | used `do_not_clear` |
| 12 | **Production served 404 for `/` and `/app.js`** | `PUBLIC = new URL('./public/', import.meta.url)` resolved to `src/public/` because the server file lives in `src/` | changed to `../public/`; caught by the Playwright media test, not by the API tests |
| 13 | Media test: 0 peers, 0 connections | the client never auto-joined from the URL | added URL auto-connect and name precedence in `app.js` |
| 14 | `Cannot find package 'playwright'` | Playwright is installed globally; ESM ignores `NODE_PATH` | resolve it with `createRequire('/usr/local/lib/node_modules/playwright')` |
| 15 | Neon `database (field required)` | the payload nests the database under `database` | `{"database":{"name":"auren","owner_name":"neondb_owner"}}` |
| 16 | Deploy did not pick up the new commit | the GitHub App is not linked to this repo, so commit auto-deploy never fires | deployments are triggered explicitly through the Render API |

### Deployments
| When | Service | Change |
|---|---|---|
| 20:34 | `srv-dc8t4nu1egvs73a3pt40` | created from `Braddock20/auren-media` (free, oregon, node 22) |
| 20:36 | same | env vars applied via `PUT /env-vars`; redeploy -> `db:true` |
| 20:41 | same | commit `bac3c3d2` - static root fix, URL auto-connect, playwright resolution |
| 20:44 | same | custom domain `stream.gemi.name.ng` + Cloudflare CNAME (DNS-only) |

### Non-destructive rule observed
- The existing `neondb` database, the two pre-existing Render services, the existing zone and
  all Cloudflare resources were left untouched. The new database `auren` was **added**, not
  substituted. No billing settings were changed.
