# Viewer sees a blank tile - playbook

The client now states the reason on screen instead of showing a silent black rectangle.
Read the tile overlay (top-left of the tile) and the banner at the top of the page.

| What you see | Meaning | Fix |
|---|---|---|
| Tile overlay: host has no camera | the broadcaster has no camera/microphone (blocked, in use, or none) | on the HOST device: tap the camera icon in the address bar, allow, then reload and go live again |
| Tile overlay: connecting... forever | signalling reached the server but the media path did not | click retry on the tile; if it persists, run test network |
| Tile overlay: no network route - retry | ICE could not build a path (UDP blocked, symmetric NAT) | try another network (WiFi vs mobile data); if both fail the network needs a TURN relay |
| Banner: Click anywhere to start video playback | browser autoplay policy | click once anywhere on the page |
| Banner: Waiting for the broadcaster to join this room | nobody is publishing yet | start the broadcast on the host device first |
| Banner on host: Camera or microphone unavailable | getUserMedia failed on the host | grant camera and mic permission, close other apps using the camera, reload |
| Status: error: room_not_found | wrong room id | the id is generated per room - copy it from the host page |
| Status: error: bad_host_token / bad_password | wrong token for that role | for a viewer of a private room enter the room password, not the host token |
| Status: error: room_full / peer_limit | the room hit its cap | start a new room, or raise MAX_VIEWERS_PER_ROOM / MAX_PEERS_PER_ROOM |

## Correct order of operations

1. On the HOST device: open the app, click Create room + go live, allow camera and microphone.
   The host status pill must read live (not "no camera").
2. Copy the room id from the host page (it is written into the room field automatically).
3. On the VIEWER device: open the app, paste the room id, click Join by id (role = viewer).
   The viewer tile must change from connecting... to media receiving.

## The network test

The test network button gathers ICE candidates and reports their types:

- srflx or prflx present -> a public route exists, media should flow.
- only host candidates -> the network blocks outbound UDP. A relay is required, and the only
  relays that work need credentials we do not have yet (see STRATEGY.md rung 6).

Home WiFi-to-WiFi usually works. WiFi-to-mobile-data often works too, but a strict corporate
or school network frequently blocks UDP entirely.

## Two things that are expected, not bugs

- First load in the morning or late at night can take 30-75 seconds. Outside the always-on
  window the free instance sleeps; the first request wakes it. The client reconnects by itself.
- A tile stays black until the host publishes. If the host mutes the camera the viewer sees a
  black tile with a live audio track - that is the camera track, not a bug.

## What the app cannot fix

If test network reports no public candidate on every network you try, the viewer needs a TURN
relay. Set TURN_URLS, TURN_USERNAME and TURN_CREDENTIAL on the service and every client
receives it automatically in the join handshake - no client change needed.
