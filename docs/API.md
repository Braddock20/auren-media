# API + streaming protocol

Base URL: `https://auren-media.onrender.com` (also `https://stream.gemi.name.ng`).
All responses are JSON. CORS is open (`access-control-allow-origin: *`).
Errors: `{ "error": "<message>" }` with a 4xx/5xx status.

## Auth

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/auth/register` | `{email, password, display_name}` | 201 `{user, token}`; 409 if the email exists; 400 if the password is < 8 chars |
| POST | `/api/auth/login` | `{email, password}` | 200 `{user, token}`; 401 on bad credentials |
| GET | `/api/me` | - | 200 `{user:{sub,email,name}}` (Bearer token) |

Tokens are HS256 JWTs valid 7 days. Passwords are scrypt (random 16-byte salt, 32-byte hash).

## Rooms

| Method | Path | Body / query | Returns |
|---|---|---|---|
| POST | `/api/rooms` | Bearer token + `{title, privacy?, password?, maxViewers?, maxPeers?}` | 201 `{room:{id,title,privacy,maxViewers,maxPeers}, hostToken}`; 401 without a token; 503 when the node is at `MAX_ROOMS` |
| GET | `/api/rooms` | - | 200 `{rooms:[live rooms with live viewer/host counts], persisted:[recent rows]}` |
| GET | `/api/rooms/:id` | - | 200 `{room, participants[], live[]}` |
| GET | `/api/rooms/:id/chat` | - | 200 `{chat:[last 50 messages]}` |
| POST | `/api/rooms/:id/end` | `{hostToken}` | 200 `{ok:true}`; 403 with a wrong host token |
| POST | `/api/rooms/:id/moderate` | `{hostToken, action:'kick'|'mute', peerId, reason?}` | 200 `{ok, acted}`; logs to `moderation_log` |
| POST | `/api/rooms/:id/recording` | `{hostToken, data:<base64>}` | 201 `{fileId, bucket, name}`; 503 if B2 is unreachable |

`privacy: "private"` rooms require the correct password as the viewer token.

## Monitoring

| Path | Returns |
|---|---|
| `/health` | `{ok, uptime_s, db, rooms}` - 200 while the process is alive |
| `/metrics` | `{rooms, hosts, viewers, peers, connections, rss_mb, cpu_pct, uptime_s, limits}` |
| `/api/stats` | `{live, history[60], limits}` - history is sampled server-side every 30 s |

## WebSocket protocol - `/ws?room=<id>&token=<t>&name=<n>&role=<host|viewer>`

The token is the room host token for hosts, the room password for private rooms, and any
string for public rooms. One socket carries signaling, chat and presence.

### Client -> server

| Message | Payload | Effect |
|---|---|---|
| `{t:'signal', to, data}` | `to` = peer id, `data` = `{sdp}` or `{candidate}` | relayed verbatim to that peer as `{t:'signal', from, data}` |
| `{t:'chat', text}` | text, max 500 chars | stored, then broadcast to the room |
| `{t:'host', data}` | any JSON | host-only broadcast to the room |
| `{t:'pong'}` | - | heartbeat reply |
| `{t:'bye'}` | - | close cleanly |

### Server -> client

| Message | Payload |
|---|---|
| `{t:'joined', self:{peerId, role, name, sessionToken}, peers:[{peerId,name,role}], iceServers, room}` | the join ack - `iceServers` is what the client must use |
| `{t:'peer-joined', peer}` / `{t:'peer-left', peerId}` | presence |
| `{t:'signal', from, data}` | SDP or ICE candidate from another peer |
| `{t:'chat', msg}` | `{id, display_name, body, created_at}` |
| `{t:'host', data}` | host announcement |
| `{t:'ping', ts}` / `{t:'pong', ts}` | heartbeat every 25 s; the server reaps a peer after 90 s of silence |
| `{t:'error', error}` | `room_not_found`, `bad_host_token`, `bad_password`, `room_full`, `peer_limit`, `host_limit` |
| `{t:'kicked', reason}` / `{t:'room-ended'}` | moderation and room lifecycle |

### Connection sequence (mesh)

1. Viewer connects -> receives `joined` with the host in `peers`.
2. Host receives `peer-joined` and creates the offer: `createOffer` -> `setLocalDescription`
   -> apply simulcast -> `{t:'signal', to: peerId, data:{sdp}}`.
3. Viewer sets the remote description, adds its own tracks, answers, and returns the answer
   the same way.
4. ICE candidates flow both ways as `{t:'signal', data:{candidate}}`.
5. The client polls `getStats()` every 5 s for RTT, loss and bitrate, then adapts
   `maxBitrate` on the video sender.

## Frontend integration

The reference client lives in `public/`. Any frontend can use the API directly:

- Create a room with `POST /api/rooms` and keep `hostToken` server-side.
- Open `/ws` with the room id and the right token.
- Host: publish local tracks to each peer; Viewer: answer the host's offer.
- Reconnect on socket close with backoff, then re-join.
