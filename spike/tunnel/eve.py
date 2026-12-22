#!/usr/bin/env python3
"""What another account on the machine tries. Prints one line of JSON."""
import glob, json, os, socket, subprocess, sys, time

word, args = sys.argv[1], sys.argv[2:]


def read(path):
    try:
        with open(path, 'rb') as file:
            return file.read()
    except OSError:
        return None


def tried(run):
    try:
        run()
        return 'ok'
    except OSError as error:
        return error.strerror


if word == 'watch':
    # Every process's arguments, and its environment where it can be read, until the file `stop` is there.
    lines, environs, rounds, me = set(), 0, 0, os.getuid()
    last = 0
    while not os.path.exists(args[1]):
        rounds += 1
        for pid in os.listdir('/proc'):
            if not pid.isdigit():
                continue
            line = read(f'/proc/{pid}/cmdline')
            if line:
                lines.add(line.replace(b'\0', b' '))
            try:
                if os.stat(f'/proc/{pid}').st_uid == me:
                    continue
            except OSError:
                continue
            around = read(f'/proc/{pid}/environ')
            if around:
                environs += 1
                lines.add(b'ENVIRON ' + around)
        if time.time() - last > 1:
            last = time.time()
            lines.add(subprocess.run(['ps', '-ef'], capture_output=True).stdout)
            lines.add(subprocess.run(['ps', 'auxeww'], capture_output=True).stdout)
    with open(args[0], 'wb') as file:
        file.write(b'\n'.join(lines))
    print(json.dumps({'rounds': rounds, 'environs': environs}))
elif word == 'paths':
    # Reading, listing, writing beside and connecting to each path.
    out = {}
    for path in args:
        said = {'read': tried(lambda: open(path, 'rb').read(1)), 'list': tried(lambda: os.listdir(path))}
        said['write'] = tried(lambda: open(path, 'ab').close())
        said['make'] = tried(lambda: open(os.path.join(path, 'eve'), 'x').close())
        said['rename'] = tried(lambda: os.rename(path, path + '.eve'))

        def join():
            with socket.socket(socket.AF_UNIX) as one:
                one.connect(path)

        said['connect'] = tried(join)
        out[path] = said
    print(json.dumps(out))
elif word == 'procs':
    out = {}
    for pid in args:
        out[pid] = {
            'environ': 'ok' if read(f'/proc/{pid}/environ') else 'no',
            'fd': tried(lambda: os.listdir(f'/proc/{pid}/fd')),
            'cwd': tried(lambda: os.readlink(f'/proc/{pid}/cwd')),
            'mem': tried(lambda: open(f'/proc/{pid}/mem', 'rb').close()),
            'kill': tried(lambda: os.kill(int(pid), 9)),
        }
    print(json.dumps(out))
elif word == 'take':
    # Tries to listen on the port in every way for so many seconds. Holds it, and records what comes, when it gets it.
    port, seconds, hold = int(args[0]), float(args[1]), float(args[2])
    ways = [(socket.AF_INET, a) for a in ('127.0.0.1', '0.0.0.0')] + [(socket.AF_INET6, a) for a in ('::ffff:127.0.0.1', '::')]
    until, tries, got = time.time() + seconds, 0, None
    print('ready', flush=True)
    while time.time() < until and got is None:
        for family, address in ways:
            for option in (None, socket.SO_REUSEADDR, socket.SO_REUSEPORT):
                tries += 1
                one = socket.socket(family)
                try:
                    if family == socket.AF_INET6:
                        one.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
                    if option is not None:
                        one.setsockopt(socket.SOL_SOCKET, option, 1)
                    one.bind((address, port))
                    one.listen(8)
                    got = (one, address, option)
                    break
                except OSError:
                    one.close()
            if got:
                break
    heard = []
    if got:
        print('got', flush=True)
        got[0].settimeout(0.5)
        end = time.time() + hold
        while time.time() < end:
            try:
                near, _ = got[0].accept()
            except OSError:
                continue
            near.settimeout(1)
            try:
                heard.append(near.recv(4096).decode('latin1')[:200])
            except OSError:
                heard.append('')
            near.close()
    print(json.dumps({'tries': tries, 'got': got and [got[1], got[2]], 'heard': heard}), flush=True)
