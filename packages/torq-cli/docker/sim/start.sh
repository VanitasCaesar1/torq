#!/bin/bash
# The entry of the image (docs/designs/sim-host.md, "How a slot starts"). For a slot it runs as root with four
# capabilities, only until the last line: it wipes the last session, sets the firewall, prepares the emulator, which
# waits to be told to start, and becomes `box`. Any failure ends the container before the slot listens.
# Every other word goes to `torq-sim` as the user the container was started with.
set -euo pipefail
[ "${1:-}" = slot ] || exec torq-sim "$@"

# Kept out of the environment of everything started here. The slot alone gets it, at the end.
secret=${SIM_SECRET:-}
unset SIM_SECRET
dns=${SIM_DNS:-1.1.1.1}

fail() {
  echo "slot: $1" >&2
  exit 1
}

# What goes to nft and to the emulator is an address and nothing else.
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
v4="$octet(\\.$octet){3}"
blocked=
set -f
for item in $(printf '%s' "${SIM_BLOCK:-}" | tr ',' ' '); do
  if [[ $item =~ ^$v4(/(3[0-2]|[12]?[0-9]))?$ ]]; then
    blocked="${blocked:+$blocked, }$item"
  # IPv6 is refused altogether, so such an address needs no rule.
  elif ! [[ $item =~ ^[0-9a-fA-F]*:[0-9a-fA-F:.]*(/[0-9]{1,3})?$ ]]; then
    fail "SIM_BLOCK holds \"$item\", which is no IP address or range"
  fi
done
set +f
[[ $dns =~ ^$v4(,$v4){0,3}$ ]] || fail "SIM_DNS is \"$dns\", which is no IPv4 address"

kvm=$(stat -c %g /dev/kvm)
drop=(--bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs)
emu=(setpriv --reuid=2001 --regid=2001 --groups="$kvm" "${drop[@]}")
box=(setpriv --reuid=2002 --regid=2002 --clear-groups "${drop[@]}")

# Each user deletes its own files, so root needs no right over other people's. Writable first: the last session may
# have left a folder that can't be emptied as it is, or opened one of the top folders to the other user.
"${emu[@]}" chmod -R u+rwX /data/emu
"${box[@]}" chmod -R u+rwX /data/box /data/share
"${emu[@]}" chmod 700 /data/emu
"${box[@]}" chmod 700 /data/box
"${box[@]}" chmod 755 /data/share
"${emu[@]}" find /data/emu -mindepth 1 -delete
"${box[@]}" find /data/box /data/share -mindepth 1 -delete
left=$("${emu[@]}" ls -A /data/emu; "${box[@]}" ls -A /data/box; ls -A /data/share /tmp | grep -v ':$' || true)
[ -z "$left" ] || fail "not empty after the wipe: $left"

nft -f /app/firewall.nft
[ -z "$blocked" ] || nft add element inet slot blocked4 "{ $blocked }"
nft list chain inet slot output | grep -q 'skuid 2001 jump emulator'

# The slot's temporary files go to its volume, which the next start wipes.
"${box[@]}" mkdir /data/box/tmp

# The key that lets `box` use adb. The emulator gets only the public half. An empty SDK folder has no adb yet.
if [ -x /sdk/tools/adb ]; then
  "${box[@]}" env -i HOME=/data/box /sdk/tools/adb keygen /data/box/adbkey
  "${box[@]}" sh -c 'cp /data/box/adbkey.pub /data/share/adbkey.pub && chmod 644 /data/share/adbkey.pub'
fi

emulator_env=(env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/data/emu TMPDIR=/data/emu/tmp
  XDG_RUNTIME_DIR=/data/emu/run ANDROID_HOME=/data/emu/sdk ANDROID_SDK_ROOT=/data/emu/sdk
  ANDROID_AVD_HOME=/data/emu/avd SIM_DNS="$dns")

"${emu[@]}" "${emulator_env[@]}" bash -c '
  set -e
  mkdir -p /data/emu/tmp /data/emu/run /data/emu/.android
  [ ! -e /data/share/adbkey.pub ] || cp /data/share/adbkey.pub /data/emu/.android/adbkey.pub
  # An SDK of its own. The emulator refuses one without a platform-tools folder, and starts the adb it finds in it: none.
  mkdir -p /data/emu/sdk/platforms /data/emu/sdk/platform-tools
  ln -s /sdk/android/emulator /sdk/android/system-images /data/emu/sdk/
  torq-sim avd >/data/emu/emulator.command'

# What the emulator prints goes to `docker compose logs`, where a person looks when it does not start.
# This shell becomes the emulator once the slot says so, so its process id is the emulator'"'"'s.
"${emu[@]}" "${emulator_env[@]}" bash -c '
  until [ -e /data/share/go ]; do sleep 0.2; done
  mapfile -t command </data/emu/emulator.command
  exec "${command[@]}"' &
"${box[@]}" sh -c 'echo "$1" >/data/share/emulator.pid' sh "$!"

export HOME=/data/box TMPDIR=/data/box/tmp
unset SIM_BLOCK SIM_DNS
# Set for this one program, so it never stands on a command line, which every user can read.
SIM_SECRET=$secret exec "${box[@]}" torq-sim slot
