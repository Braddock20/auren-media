#!/usr/bin/env bash
# Turn a fresh Ubuntu box into the UDP-capable half of Auren Media.
# Recommended box: Oracle Cloud Always Free A1 (4 OCPU / 24 GB / 200 GB disk / 10 TB egress).
#   1. coturn  - a real TURN relay  -> fixes viewers behind symmetric NAT
#   2. LiveKit - an SFU              -> fixes the host-uplink ceiling (one host, many viewers)
#   3. our app stays on Render       -> auth, rooms, chat, moderation (5 GB egress is enough there)
#
# Usage:  ssh ubuntu@<box-ip> && bash provision-udp-box.sh
set -euo pipefail
echo "== Auren Media UDP box provisioning =="

sudo apt-get update -qq
sudo apt-get install -y -qq coturn docker.io curl openssl

TURN_SECRET="$(openssl rand -hex 24)"
TURN_USER=auren
PUBLIC_IP="$(curl -s https://api.ipify.org)"

sudo tee /etc/turnserver.conf > /dev/null <<CONF
listening-port=3478
tls-listening-port=5349
fingerprint
lt-cred-mech
user=USERTOKEN
realm=auren.media
external-ip=IPTOKEN
min-port=49160
max-port=49200
no-multicast-peers
no-cli
CONF
sudo sed -i "s|USERTOKEN|$TURN_USER:$TURN_SECRET|" /etc/turnserver.conf
sudo sed -i "s|IPTOKEN|$PUBLIC_IP|" /etc/turnserver.conf
sudo systemctl enable --now coturn
echo "coturn running: udp/3478 tcp/3478 tls/5349"

sudo mkdir -p /opt/livekit/data
sudo docker run -d --name livekit --restart always \
  -p 7880:7880 -p 7881:7881 -p 7882:7882/udp \
  -v /opt/livekit/data:/data \
  livekit/livekit-server --dev --bind 0.0.0.0
echo "livekit up: ws://$PUBLIC_IP:7880"

cat <<ENV

== paste these into the Render service environment ==
LIVEKIT_URL=ws://$PUBLIC_IP:7880
LIVEKIT_API_KEY=devkey
LIVEKIT_API_SECRET=secret
TURN_URLS=turn:$PUBLIC_IP:3478?transport=udp,turns:$PUBLIC_IP:5349?transport=tcp
TURN_USERNAME=$TURN_USER
TURN_CREDENTIAL=$TURN_SECRET
ENV
echo "== done - the app picks these up on the next deploy, no code change =="
