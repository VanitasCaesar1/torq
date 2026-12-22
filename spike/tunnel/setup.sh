#!/bin/bash
# Three accounts on one runner: this one (the developer), `srv` (the server's) and `eve` (someone else on the
# developer's machine). Four sshd on 127.0.0.1 only. All keys are made here and end with the runner.
set -xeuo pipefail
USER=${USER:-root}
cd "$(dirname "$0")/../.."
OPT=/srv/spike
command -v /usr/sbin/sshd > /dev/null || { sudo apt-get update -q; sudo apt-get install -qy openssh-server; }
sudo systemctl disable --now ssh.socket ssh.service 2> /dev/null || true
sudo mkdir -p $OPT /run/sshd /srv/app /srv/sim
sudo chown "$USER" $OPT /srv/app
sudo install -m 755 "$(readlink -f "$(command -v bun)")" /usr/local/bin/bun
bun build packages/torq-cli/src/bin.ts --target=bun --outfile $OPT/bin.js > /dev/null
bun build spike/tunnel/gate.ts --target=bun --outfile $OPT/gate.js > /dev/null
cp spike/tunnel/eve.py spike/tunnel/terminal.py $OPT/
chmod -R go+rX $OPT
for name in srv eve; do sudo useradd -m -s /bin/bash $name; sudo usermod -p '*' $name; done
sudo chown srv /srv/sim
printf '#!/bin/sh\nexec /usr/local/bin/bun ${SPIKE_BIN:-%s/bin.js} "$@"\n' $OPT | sudo tee /usr/local/bin/torq > /dev/null
# `docker compose` of the server's folder: `exec` runs the gate's own command, `up -d` has nothing to do.
sudo tee /usr/local/bin/docker > /dev/null <<'D'
#!/bin/sh
case "$*" in
  'compose exec -T gate torq-sim token '*) shift 5; shift; exec /usr/local/bin/bun /srv/spike/gate.js token "$@" ;;
  'compose up -d') exit 0 ;;
esac
echo "stand-in docker: $*" >&2; exit 1
D
sudo chmod 755 /usr/local/bin/torq /usr/local/bin/docker
sudo -u srv sh -c 'mkdir -p ~/torq-sim ~/.ssh && printf "SIM_NAME=vps\nSIM_BLOCK=\n" > ~/torq-sim/.env'

mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_spike
ssh-keygen -q -t ed25519 -N 'spike-words' -f ~/.ssh/id_pass
sudo sh -c "cat $HOME/.ssh/id_spike.pub $HOME/.ssh/id_pass.pub > ~srv/.ssh/authorized_keys; chown -R srv: ~srv/.ssh; chmod 700 ~srv/.ssh; chmod 600 ~srv/.ssh/authorized_keys"
sudo ssh-keygen -q -t ed25519 -N '' -f $OPT/host_key
host=$(cut -d' ' -f1,2 $OPT/host_key.pub)
: > ~/.ssh/known_hosts
write() { # name port extra
  printf 'Port %s\nListenAddress 127.0.0.1\nHostKey %s/host_key\nPidFile %s/sshd-%s.pid\nUsePAM yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nAllowUsers srv\n%b' "$2" $OPT $OPT "$1" "$3" | sudo tee $OPT/sshd-$1.conf > /dev/null
  echo "[127.0.0.1]:$2 $host" >> ~/.ssh/known_hosts
  sudo mkdir -p -m 755 /run/sshd
  sudo /usr/sbin/sshd -f $OPT/sshd-$1.conf -E $OPT/sshd-$1.log || { ls -ld /run/sshd $OPT; sudo cat $OPT/sshd-$1.log; exit 1; }
}
write main 2201 ''
write notcp 2202 'AllowTcpForwarding no\n'
write nostream 2203 'AllowStreamLocalForwarding no\n'
write jump 2204 ''
echo '{"name":"App"}' > /srv/app/app.json
ssh -V
ss -ltn
