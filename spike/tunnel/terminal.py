#!/usr/bin/env python3
"""Runs a command on a terminal of its own, types `$TYPE` where a passphrase is asked for, prints what it said."""
import os, pty, select, sys, time

pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
said, answered = b'', 0
end = time.time() + 150
interrupt = time.time() + float(os.environ.get('CTRL_C_AFTER', '1000'))
while time.time() < end:
    if time.time() > interrupt:
        interrupt = end
        os.write(terminal, b'\x03')
    if select.select([terminal], [], [], 0.2)[0]:
        try:
            part = os.read(terminal, 4096)
        except OSError:
            break
        if not part:
            break
        said += part
        if said.lower().count(b'enter passphrase') > answered:
            answered += 1
            os.write(terminal, (os.environ.get('TYPE', '') + '\n').encode())
os.close(terminal)
_, status = os.waitpid(pid, 0)
sys.stdout.write(said.decode('utf8', 'replace'))
print(f'\nASKED {answered}')
sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 255)
