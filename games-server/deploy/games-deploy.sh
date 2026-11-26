#!/bin/bash
# Installs a new games-server binary read from stdin and restarts the service if it changed.
# Runs as root through a forced SSH command, so it accepts nothing but the binary.
set -euo pipefail
dest=/opt/games-server/games-server
tmp=$(mktemp /opt/games-server/.upload.XXXXXX)
trap 'rm -f "$tmp"' EXIT
head -c 50000000 > "$tmp"
size=$(stat -c %s "$tmp")
if [ "$size" -lt 1000000 ] || [ "$(head -c 4 "$tmp" | od -An -tx1 | tr -d ' ')" != "7f454c46" ]; then
  echo "rejected: not a linux binary ($size bytes)" >&2
  exit 1
fi
if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
  echo "unchanged, not restarting"
  exit 0
fi
chmod 755 "$tmp"
mv "$tmp" "$dest"
systemctl restart games-server
sleep 1
systemctl is-active games-server
curl -fsS http://127.0.0.1:8090/games/health
