#!/bin/bash
# The CLI from before the fix and with it, a program that starts an emulator as `torq sim check` does, and a stand-in
# emulator and adb.
set -xeuo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
OPT=/srv/spike
sudo mkdir -p $OPT/before /srv/app
sudo chown -R "$USER" $OPT /srv/app
echo '{"name":"App"}' > /srv/app/app.json
sudo install -m 755 "$(readlink -f "$(command -v bun)")" /usr/local/bin/bun
git worktree add -f /tmp/before 74bdbb21
ln -s "$PWD/node_modules" /tmp/before/node_modules
for at in packages/*/node_modules; do [ -e "/tmp/before/$at" ] || ln -s "$PWD/$at" "/tmp/before/$at"; done
build() { # tree out
  bun build "$1/packages/torq-cli/src/bin.ts" --target=bun --outfile "$2/bin.js" > /dev/null
  cp spike/tunnel/emulator-start.ts "$1/packages/torq-cli/src/spike-start.ts"
  bun build "$1/packages/torq-cli/src/spike-start.ts" --target=bun --outfile "$2/start.js" > /dev/null
  rm "$1/packages/torq-cli/src/spike-start.ts"
}
build "$ROOT" $OPT
build /tmp/before $OPT/before
printf '#!/bin/sh\nexec /usr/local/bin/bun ${SPIKE_BIN:-%s/bin.js} "$@"\n' $OPT | sudo tee /usr/local/bin/torq > /dev/null
sudo chmod 755 /usr/local/bin/torq
cp spike/tunnel/emulator-fake.js $OPT/
chmod -R go+rX $OPT
dpkg -s bubblewrap > /dev/null 2>&1 || { sudo apt-get update -q; sudo apt-get install -qy bubblewrap; }
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 || true
