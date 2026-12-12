"""Exercise the actual POSIX prompt with a controlling PTY; synthetic data only."""
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import termios
import time

# Keep the controlling session alive until the parent has checked restoration.
# macOS revokes its slave terminal when the session leader exits.
if sys.argv[1] == '--session':
    status_fd, release_fd = map(int, sys.argv[2:4])
    signal.signal(signal.SIGINT, lambda *_: None)
    status = subprocess.call(sys.argv[4:])
    os.write(status_fd, str(status).encode())
    os.close(status_fd)
    os.read(release_fd, 1)
    sys.exit(0)

script, raw_mode = sys.argv[1:]
shell = '/bin/dash' if raw_mode.startswith('dash-') else '/bin/sh'
mode = raw_mode.removeprefix('dash-')
master, slave = pty.openpty()
before = termios.tcgetattr(slave)
status_read, status_write = os.pipe()
release_read, release_write = os.pipe()

def attach():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

streams = dict(stdin=slave, stdout=slave, stderr=slave)
if mode in ('stdin', 'stdout', 'stderr'):
    streams[mode] = subprocess.DEVNULL
if mode == 'no-tty':
    streams = dict(stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
env = dict(os.environ)
for key in ('CI', 'CONTINUOUS_INTEGRATION', 'GITHUB_ACTIONS', 'TF_BUILD', 'BUILD_ID', 'JENKINS_URL'):
    env.pop(key, None)
if mode == 'ci':
    env['CI'] = 'true'
flags = {'trace': '-x', 'verbose': '-v', 'export': '-a'}
args = [shell] + ([flags[mode]] if mode in flags else []) + [script]
child = subprocess.Popen(
    [sys.executable, __file__, '--session', str(status_write), str(release_read), *args],
    **streams, env=env, pass_fds=(status_write, release_read),
    preexec_fn=attach if mode != 'no-tty' else os.setsid,
)
os.close(status_write)
os.close(release_read)
output = b''
sent = False
confirmed = False
invite_payload = b'synthetic-private-invite-249'
invitation = b'https://sealbridge.app/j#' + invite_payload
stage = 'waiting for the invitation prompt or shell exit'
deadline = time.monotonic() + 30
try:
    while time.monotonic() < deadline:
        if select.select([master], [], [], 0.05)[0]:
            try:
                output += os.read(master, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
        # Verbose shells print the function's source, including the prompt's
        # string literal. Only an actual terminal prompt may receive input.
        if not sent and re.search(rb'(?:^|[\r\n])Paste an invitation \(hidden\), or press Enter to skip: $', output):
            # The terminal must already have echo disabled before input arrives.
            assert not termios.tcgetattr(slave)[3] & termios.ECHO
            sent = True
            if mode == 'interrupt':
                os.write(master, b'\x03')
                stage = 'waiting for shell exit after Ctrl-C at the invitation prompt'
            else:
                value = b'\n' if mode == 'empty' else b'\x04' if mode == 'eof' else invitation + b'\n'
                os.write(master, value)
                stage = 'waiting for confirmation or shell exit after sending invitation input'
        if sent and not confirmed and b'Type y to accept [y/N]: ' in output:
            confirmed = True
            assert not termios.tcgetattr(slave)[3] & termios.ECHO
            answer = {'decline': b'n\n', 'default': b'\n', 'confirm-eof': b'\x04', 'confirm-interrupt': b'\x03', 'other': b'yes\n'}.get(mode, b'y\n')
            os.write(master, answer)
            stage = {
                'confirm-interrupt': 'waiting for shell exit after Ctrl-C at the confirmation prompt',
                'confirm-eof': 'waiting for shell exit after EOF at the confirmation prompt',
            }.get(mode, 'waiting for shell exit after answering the confirmation prompt')
        if select.select([status_read], [], [], 0)[0]:
            status = int(os.read(status_read, 32))
            while select.select([master], [], [], 0)[0]:
                # macOS reports a readable PTY at EOF; Linux may report EIO.
                # Neither means there is more output to drain.
                try:
                    remaining = os.read(master, 65536)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
                if not remaining:
                    break
                output += remaining
            break
    else:
        redacted = output.replace(invitation, b'[redacted]').replace(invite_payload, b'[redacted]')
        raise RuntimeError(f'prompt hung in {raw_mode} mode ({stage}); terminal tail: {redacted[-512:]!r}')
    restored = termios.tcgetattr(slave) == before
    assert invite_payload not in output, 'invitation leaked'
    print(json.dumps(dict(status=status, prompted=sent, restored=restored, output=output.decode(errors='replace'))))
finally:
    os.close(release_write)
    try:
        child.wait(timeout=1)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait()
    os.close(status_read)
    os.close(master)
    os.close(slave)
