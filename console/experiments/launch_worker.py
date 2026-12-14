"""Detach one driver while retaining its real exit code across Console restarts."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time

# The launcher executes this file with the configured platform as its cwd.
if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from console.harness.assistant_drivers import redact_secrets

MAX_LINE = 65536


def main(argv):
    if len(argv) < 4 or argv[2] != '--' or not re.fullmatch(r'console-[A-Za-z0-9._-]{1,180}', argv[1]):
        return 2
    directory, run_id, command = argv[0], argv[1], argv[3:]
    started = time.time()
    secret_parts = [part for name, value in os.environ.items()
                    if any(marker in name.upper() for marker in ('KEY', 'TOKEN', 'SECRET', 'PASSWORD'))
                    for part in value.splitlines() if part]
    try:
        process = subprocess.Popen(command, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        assert process.stdout is not None
        while True:
            line = process.stdout.readline(MAX_LINE + 1)
            if not line:
                break
            if len(line) > MAX_LINE and not line.endswith(b'\n'):
                # Do not expose partial secrets in a split or arbitrarily long line.
                while line and not line.endswith(b'\n'):
                    line = process.stdout.readline(MAX_LINE + 1)
                print('[oversized log line omitted]', flush=True)
                continue
            text = line.decode('utf-8', errors='replace')
            # API credentials supplied for this launch may not be saved in the Console.
            print(redact_secrets(text, os.environ, secrets=secret_parts, scrub_urls=True), end='', flush=True)
        process.stdout.close()
        exit_code = process.wait()
    except OSError as error:
        print(f'driver could not start: {error}', file=sys.stderr, flush=True)
        exit_code = 127
    receipt = {'schema': 1, 'run_id': run_id, 'exit_code': exit_code,
               'started_at': started, 'finished_at': time.time()}
    if exit_code == 0 and '--runs-root' in command:
        # A detached launch finishes even if the UI is closed. Library errors must
        # never change the actual driver exit status or discard its receipt.
        try:
            from console.experiments import launch_logs, version_sync
            start = launch_logs.receipt(run_id, directory, 'name') or {}
            if start.get('versioning'):
                runs = Path(command[command.index('--runs-root') + 1])
                receipt['versioning'] = version_sync.publish(
                    Path(directory).parent, runs / run_id, start['versioning'], receipt['finished_at'])
        except Exception as exc:
            receipt['versioning'] = {'status': 'unavailable'}
            print(f'Version library sync unavailable ({type(exc).__name__}). Original run retained.', flush=True)
    root = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    temp = '.exit-' + secrets.token_hex(16)
    try:
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=root)
        with os.fdopen(fd, 'w', encoding='utf-8') as out:
            json.dump(receipt, out)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, run_id + '.exit.json', src_dir_fd=root, dst_dir_fd=root)
    finally:
        try:
            os.unlink(temp, dir_fd=root)
        except FileNotFoundError:
            pass
        os.close(root)
    return exit_code


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
