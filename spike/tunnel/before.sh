#!/bin/bash
set -xeuo pipefail
cd "$(dirname "$0")/../.."
git worktree add -f /tmp/before 4e0ac351
ln -s "$PWD/node_modules" /tmp/before/node_modules
for at in packages/*/node_modules; do [ -e "/tmp/before/$at" ] || ln -s "$PWD/$at" "/tmp/before/$at"; done
mkdir -p /srv/spike/before
bun build /tmp/before/packages/torq-cli/src/bin.ts --target=bun --outfile /srv/spike/before/bin.js > /dev/null
! grep -q 'proc/self/ns/pid' /srv/spike/before/bin.js && grep -q 'proc/self/ns/pid' /srv/spike/bin.js
dpkg -s bubblewrap xdg-utils > /dev/null 2>&1 || { sudo apt-get update -q; sudo apt-get install -qy bubblewrap xdg-utils; }
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true
