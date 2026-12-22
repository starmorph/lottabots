#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
if [ -f /opt/render-bots-image.json ]; then
  python3 -c 'import json; m=json.load(open("/opt/render-bots-image.json")); assert m["contractVersion"] == 1 and m["nodeVersion"] == "24.24.0" and m["architecture"] == "amd64"'
  test "$(/opt/bot-node/bin/node --version)" = v24.24.0
  for command in git curl python3 runuser timeout pkill; do command -v "$command" >/dev/null; done
else
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl xz-utils git procps python3 python3-venv
# Pin the tool runtime; check the official distribution checksum before unpacking.
NODE_VERSION=24.24.0
install -d /opt/bot-node
curl --fail --silent --show-error --max-time 90 "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o /tmp/bot-node.tar.xz
expected=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
printf '%s  /tmp/bot-node.tar.xz\n' "$expected" | sha256sum --check --status
tar -xJf /tmp/bot-node.tar.xz -C /opt/bot-node --strip-components=1
rm -f /tmp/bot-node.tar.xz
fi
/opt/bot-node/bin/node /opt/render-cli.ts --install-render-bots-cli
id bot >/dev/null 2>&1 || useradd -m -s /bin/bash bot
install -d -o bot -g bot /home/bot/workspace /home/bot/workspace/outputs
if [[ -n "${1:-}" ]]; then
  mountpoint -q "$1"
  # Change only the mounted root. Its contents are writable by other project bots.
  if ! runuser -u bot -- test -w "$1"; then chown bot:bot "$1"; fi
  runuser -u bot -- ln -sT "$1" /home/bot/workspace/shared
  runuser -u bot -- test -w /home/bot/workspace/shared
  chmod 644 /opt/bot-project-drive.ts
  runuser -u bot -- /opt/bot-node/bin/node /opt/bot-project-drive.ts "$1" /home/bot/workspace "${@:2}"
fi
chmod 755 /opt/bot-workspace.mjs
# Configuration contains only skill files, never provider or relay credentials.
chown bot:bot /tmp/bot-workspace-init.json
runuser -u bot -- env -i HOME=/home/bot PATH=/opt/bot-node/bin:/usr/bin:/bin /opt/bot-node/bin/node /opt/bot-workspace.mjs restore /tmp/bot-workspace-init.json
rm -f /tmp/bot-workspace-init.json
