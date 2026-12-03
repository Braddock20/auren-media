# Infrastructure audit - 2026-12-03

Every number below was read from the provider's live API or current documentation on the
audit date. Free-tier marketing claims were not accepted without a probe.

## What we hold

| Provider | Resource | Real limits found | Verdict |
|---|---|---|---|
| Render | 2 pre-existing services (Insta, Tikgrapi) + new `auren-media` | free web service: 512 MB RAM, 0.1 CPU, **1 instance**, spins down after **15 min** idle (~1 min cold start), 750 instance-hours/workspace/month, no sticky sessions needed (single instance) | **Primary API + signaling host** |
| Cloudflare | account `littlespider`, zone `gemi.name.ng`, 21 Workers, 3 Pages | Free Plan: Workers 100k req/day, 10 ms CPU/req, 128 MB/isolate; Pages 500 builds/mo; **R2 not enabled** (`10042`, and the S3 endpoint refuses the TLS handshake) | **DNS + CDN + optional edge worker**; R2 blocked until enabled in the dashboard (billing) |
| Neon | project `aged-glade-65111600` (free) | 1 GB storage/project, **100 CU-hours**/month/project, 5 GB egress/month, scale-to-zero after 5 min idle, 10k pooled connections, max 100 projects / 10 branches | **Primary datastore** (database `auren` created) |
| Backblaze B2 | account `39d485159360`, master key | master application key = **native API only** (S3 API needs a dedicated key); 0 buckets before this project | **Object storage for recordings** |
| GitHub | `Braddock20`, 2FA on, classic PAT | public repos are fetchable by Render; private repos are not | **Source + CI** (`Braddock20/auren-media`, public to match the user's other deployed repos) |
| STUN | Google + Cloudflare public STUN | free, no credentials | **ICE bootstrap** |
| TURN | none credentialed | no free provider hands out relay credentials without an account | **Known gap** - see the bottleneck analysis |

## Why these were chosen

- One Render free instance carries API + signaling + chat. Media never touches the server, so
  the 512 MB box handles *connections*, not *media* - the only thing it must do is relay small
  JSON frames. That is the cheapest possible arrangement.
- Neon is the only free Postgres that persists without a sleep-hibernate tax that would break
  the pool. The pooled (PgBouncer) URI is used for the app, direct for migrations.
- B2 holds recordings only. Routing live video through object storage would add latency and
  egress cost for no benefit - recordings are uploaded after the fact.
- Cloudflare carries DNS and the public hostname. A Worker is available for an edge health
  probe without spending any of the Workers quota on the hot path.

## What is NOT usable

| Candidate | Reality | Consequence |
|---|---|---|
| Render free | 1 instance, 15-min sleep, no scale-out | single point of failure; the app is stateless so a redeploy is transparent |
| Cloudflare R2 | not enabled on this account | recordings fall back to local storage until R2 is enabled |
| Free TURN relay | no credentialed free relay | symmetric-NAT clients cannot connect; mesh needs STUN only |
| Cloudflare Calls / LiveKit Cloud / AWS Media | paid or credit-based | excluded - violates the zero-cost constraint |
