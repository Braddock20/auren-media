# How long can a stream last?

There is no hard cap on broadcast duration inside our code. The limit is the free tier's
idle timer, and there are two clocks to reason about.

## The two clocks

| Clock | Period | What it kills | Escape hatch |
|---|---|---|---|
| Render free spin-down | 15 minutes without inbound HTTP | the whole instance (API, signaling, chat) | keepalive (below) |
| Render proxy idle timeout | ~100 s on a silent connection | a single idle HTTP connection | the server pings every 60 s, so nothing is ever idle |
| Peer reaper | 150 s without a client message | one participant, not the stream | the client answers every server ping |
| Neon scale-to-zero | 5 minutes without a query | the database connection (wakes on the next query) | the stats sampler queries every 30 s |
| Empty-room reaper | 60 s without peers | the room record | rooms with peers live indefinitely |

## The measured answer

A live session is a WebSocket that stays open for the whole broadcast. The question is
whether Render's 15-minute idle timer counts an open WebSocket as activity. We tested it
directly: test/ws_duration.js opens one WebSocket to a live room and then makes NO further
HTTP requests for 26 minutes, answering the server pings (which is what a real client does).

- Result: see docs/ws-duration-result.json (written by the test).
- If the socket survived past 15 minutes, Render's idle timer is satisfied by WebSocket
  traffic and a stream can run indefinitely on the keepalive alone.
- If it dropped at ~15 minutes, the idle timer only counts HTTP requests - which is why the
  browser now pings /api/ping every 5 minutes.

## What keeps a stream alive in production

1. **GitHub Actions keepalive** (07:00-23:00 MSK) - an inbound HTTP request every 10
   minutes, so the instance never sleeps during the day and Neon stays warm.
2. **Browser keepalive** (always) - every open tab pings /api/ping every 5 minutes. As
   long as one viewer or the host has the page open, the instance stays awake at any hour,
   so a broadcast can run for hours overnight without a paid service.
3. **Server ping every 60 s** - keeps every WebSocket and every upstream connection alive
   through the proxy idle timeout, and doubles as the participant liveness signal.
4. **Client reconnect with backoff** (1 s -> 8 s) plus session resume - if the socket does
   drop, the client re-joins with the same peer identity and the host resumes publishing
   to it.

## Practical answer

| Scenario | Duration |
|---|---|
| Broadcast with the host tab open | **unlimited** - bounded only by the host browser, the uplink, and the Neon/B2 quotas |
| Broadcast with viewers but the host tab closed | ends with the host session; viewers reconnect and wait |
| Nobody watching | the instance sleeps after the keepalive window / 15 idle minutes; the next visitor triggers a 30-75 s cold start |
