# Failure analysis

Every row is a failure that actually happened, with the symptom, the root
cause, the fix and the guard that stops it from coming back. Nothing here is
hypothetical: each one was reproduced and fixed.

Severity: **S1** service down or data loss, **S2** feature broken, **S3**
quality or ergonomics problem.

| # | Sev | Symptom | Root cause | Fix | Guard |
|---|---|---|---|---|---|
| 1 | S1 | Cloudflare API returned 9103 for every call | the stored credential was a dead global API key | replaced with the account API token (Bearer, no email) | verify through §/accounts/{id}/tokens/verify§ |
| 2 | S2 | R2 always returned 10042 | R2 is not enabled on the account | dashboard action; the key pair is the token id | documented as a user-side prerequisite |
| 3 | S1 | Render service never picked up new code | §autoDeployTrigger: commit§ does not fire without a GitHub App link | deploys are posted manually | deployment step in the runbook |
| 4 | S2 | Environment variables were ignored after create | §envVars§ in the create body is silently dropped | §PUT /v1/services/{id}/env-vars§ | runbook |
| 5 | S3 | The service slept in the middle of a stream | Render free sleeps after 15 idle minutes | three layer keepalive (Actions window, server self ping, browser ping) | keepalive workflow + self keepalive |
| 6 | S1 | The bots lost their instance hours | the 750 free hours are shared per workspace, a 24/7 keepalive starves them | windowed keepalive 07:00-23:00 MSK | documented trade off in §STRATEGY.md§ |
| 7 | S2 | Viewers saw a black tile with no clue why | the client only logged to the console | visible failure states: per tile overlay, banner, diagnostics panel, retry | §TROUBLESHOOTING.md§ |
| 8 | S2 | "Connected" peer connections that delivered no frames | the test only asserted §connectionState === 'connected'§ | §test/media_verify.js§ asserts §videoWidth > 0§, track state and byte counters | media verification is part of the bench |
| 9 | S2 | The host's camera error was invisible to viewers | the server echoed the host broadcast back to the host and never told viewers | no self echo + a §host§ media state signal, re-announced on peer-joined | the "host has no camera" overlay |
| 10 | S2 | A second camera prompt appeared | §getUserMedia§ was not idempotent | a single cached promise | §state.camPromise§ |
| 11 | S2 | No media path but no diagnosis | no ICE visibility | one click network test that reports the candidate types | §srflx§ means a public route, only §host§ means UDP is blocked |
| 12 | S2 | A viewer whose offer was lost never recovered | no fallback offer | viewer initiated fallback after 6 s | §viewerOffer§ |
| 13 | S3 | CPU was reported as a lifetime average | the counter was never reset | instantaneous CPU metric | §/metrics§ |
| 14 | S2 | One §/metrics§ fetch timed out at peak churn | the metrics handler competed with the join burst | the handler is synchronous and cheap; the timeout was a one off under 3000 connections | benchmark records the server metrics around each rung |
| 15 | S3 | The §listRooms§ endpoint returned HTTP 500 in memory mode | the live room object holds sockets and timers and cannot be serialised | the memory fallback returns a sanitised projection | §listRooms§ projection |
| 16 | S2 | The Actions benchmark dispatch returned HTTP 422 | §environment§ is a **job level** key, not a workflow level key | moved it into the job | the workflow now dispatches and runs |
| 17 | S1 | The Pages deploy step failed | §deploy-pages§ needs an artifact from §upload-pages-artifact§ | added the artifact step and §configure-pages§ | the workflow now has 12 green steps |
| 18 | S2 | The benchmark could not run in CI | the harness hardcoded the sandbox path of Playwright | it resolves the local dependency first and falls back to the global path | §npm install --no-save playwright§ in the workflow |
| 19 | S2 | Peer-assisted distribution could never engage | a relay candidate needed a measured uplink, but only a broadcaster publishes, so every viewer measured 0 Mbps | peers are promoted speculatively and demoted once the measurement proves they are too slow | scale free qualification with a relative floor |
| 20 | S1 | Every relay connection died immediately | the topology only described who **initiates**; the other side closed the connection because it was not in its own initiate list | the topology now carries §links§ (initiate) **and** §accept§ (expect) | 20 unit tests over the topology builder |
| 21 | S1 | The relay's viewers had no edges at all | the relay viewer list holds peer id strings, but the edge builder read §.peerId§ off them and wrote the key §undefined§ | read the id directly | the raw topology is asserted in the test suite |
| 22 | S2 | A relay re-published a 2 pixel wide video | simulcast layers cannot be built on top of a received track | a relay sends a single encoding | §applySimulcast§ skips relays |
| 23 | S2 | The client sent offers to every peer before the topology arrived | the topology arrived after the peer list | the topology travels **with** the join handshake | §joined§ carries §topology§ |
| 24 | S2 | Both sides offered at the same time (glare) | the viewer fallback offer and the relay offer collided | rollback the local offer and take the remote one | §setLocalDescription({type:'rollback'})§ |
| 25 | S2 | The benchmark measured the configuration instead of the distribution | the default room caps admit 9 peers, so every rung above 8 looked identical | the benchmark requests the caps it needs to measure | the ladder reports the rejected viewers and the reasons |
| 26 | S2 | The relay changed every few seconds | the relay threshold was an absolute 8 Mbps while the measured rates were far lower | the floor is relative to the host's own measured rate | §selectPlan§ unit test |
| 27 | S3 | The benchmark measured a fixed sleep instead of a stable state | the settle time was constant | the harness waits until the number of viewers with frames stops changing | §converge_s§ is reported |

## What the failures have in common

**Almost every real failure was found by a measurement, not by a user.** The
bench harness, the UDP probe, the ICE candidate test and the server metrics
were written for exactly this reason. The two failures that reached a user
(the black tile and the lost offer) both happened because the system had no
way to say "this is broken and here is why" - the fix for both was to make the
failure visible, not to make it rarer.

## The failure modes we still cannot fix on this infrastructure

| Failure | Why it cannot be fixed here | What would fix it |
|---|---|---|
| symmetric NAT clients cannot connect | no credentialed TURN relay is obtainable for free | a TURN server on an Oracle A1 box (§scripts/provision-udp-box.sh§) |
| the host uplink saturates | the media path is the host's own uplink | an SFU (relays do not help the first hop) or a second broadcaster |
| a client behind a strict corporate proxy cannot send UDP | the platform has no UDP ingress | a TURN over TCP/TLS relay |
| the instance sleeps | Render free behaviour | the keepalive window, or a paid instance |

These are documented in [UDP-OPTIONS.md](UDP-OPTIONS.md) with the numbers that
show why each workaround is needed.
