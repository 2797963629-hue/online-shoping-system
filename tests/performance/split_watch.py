"""GG-021. Run on each Linux host over separate trusted control sessions.

Start the service side first. Send one 'ok' at a time, only after reading 'ok'
from both hosts. Stop the service side with 'finish' once the driver exits.
A closed channel or missed deadline stops the load, including Node workers.
Run the independent database checks in the caller's finally block.
"""
import argparse
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import time
from uuid import UUID


HERE = Path(__file__).resolve().parent


class Abort(Exception):
    pass


def healthy(directory, processes):
    if any(p.poll() is not None for p in processes):
        raise Abort('probe-exited')
    if any((directory / name).exists() for name in ('stop', 'fault')):
        raise Abort('probe-fault')
    # The service sampler runs every three seconds and has its own bounded
    # SQL and HTTP reads. A live but suspended sampler cannot renew this file.
    pulses = [('ready', 3)]
    if len(processes) == 2:
        pulses.append(('fault.pulse', 7))
    for name, age in pulses:
        try:
            elapsed = time.time() - (directory / name).stat().st_mtime
        except OSError:
            raise Abort('missing-heartbeat') from None
        if not -1 <= elapsed <= age:
            raise Abort('stalled-probe')


def receive(fd=0, timeout=3, *, lease=False):
    if not select.select([fd], [], [], timeout)[0]:
        raise Abort('control-timeout')
    message = os.read(fd, 60)
    if lease:
        # A local pipe can coalesce complete 3-byte writes. Consume all pending
        # renewals together so they cannot grant extra time after a disconnect.
        if not message or message != b'ok\n' * (len(message) // 3):
            raise Abort('invalid-lease')
        return b'ok\n'
    if message not in (b'ok\n', b'finish\n'):
        raise Abort('invalid-control')
    return message


def exchange(timeout=3):
    print('ok', flush=True)
    return receive(timeout=timeout)


def start_driver(options, log, err):
    return subprocess.Popen([sys.executable, '-B', '-u', HERE / 'split_watch.py', '--leased-driver', *options],
                            start_new_session=True, stdin=subprocess.PIPE, stdout=log, stderr=err)


def leased(command):
    """Supervise only our own private group, even if the parent is killed or frozen."""
    if os.getsid(0) != os.getpid() or os.getpgrp() != os.getpid():
        raise Abort('not-session-leader')
    job = subprocess.Popen(command, stdin=subprocess.DEVNULL)
    while True:
        try:
            if receive(lease=True) != b'ok\n':
                raise Abort('expired')
        except (Abort, OSError):
            os.killpg(os.getpgrp(), signal.SIGKILL)
            raise
        code = job.poll()
        if code is not None:
            return code


def follow(job, check, ping):
    result = None
    try:
        while True:
            check()
            result = job.poll()
            if result is not None:
                return result
            if ping() != b'ok\n':
                raise Abort('control-lost')
            try:
                job.stdin.write(b'ok\n')
                job.stdin.flush()
            except BrokenPipeError:
                result = job.wait(timeout=1)
                return result
    finally:
        # The driver owns a new POSIX session. Its Node subprocesses and workers
        # must not keep generating requests after a guard or control failure.
        if result != 0:
            try:
                os.killpg(job.pid, signal.SIGTERM)
                try:
                    job.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
                # The leader may have exited while a paused worker remains.
                os.killpg(job.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            job.wait(timeout=3)


def run(args):
    directory = args.output
    directory.mkdir(mode=0o700)
    processes = []
    common = ['--isolated-test-db', '--port', str(args.port), '--client-config', str(args.client_config)]
    guard = ['--output', directory / 'guard.json', '--ready-file', directory / 'ready',
             '--stop-file', directory / 'stop', '--fault-file', directory / 'fault',
             '--seconds', str(args.seconds + 4200)]
    users = ['--users', str(args.users)]

    def spawn(script, options, log):
        return subprocess.Popen([sys.executable, '-B', '-u', HERE / script, *options],
                                start_new_session=True, stdin=subprocess.DEVNULL, stdout=log, stderr=err)

    def check():
        healthy(directory, processes)

    success = False
    with (directory / 'private.log').open('xb') as err:
        try:
            if args.role == 'service':
                processes.append(spawn('capacity_monitor.py', [
                    *common, *users, '--server-uuid', str(args.server_uuid), '--output', directory / 'monitor.json',
                    '--fault-file', directory / 'fault'], err))
            else:
                guard.extend(['--ssh-pid', str(args.ssh_pid)])
            processes.append(spawn('split_guard.py', guard, err))
            until = time.monotonic() + 7
            while (not (directory / 'ready').exists() or
                   (args.role == 'service' and not (directory / 'fault.pulse').exists())):
                if (any(p.poll() is not None for p in processes) or time.monotonic() >= until
                        or (directory / 'fault').exists()):
                    raise Abort('guard-start')
                time.sleep(0.05)
            check()
            if args.role == 'service':
                # Only the initial handshake precedes the load host SSH login.
                message = exchange(timeout=20)
                while message == b'ok\n':
                    check()
                    message = exchange()
                check()
                success = True
            else:
                if exchange() != b'ok\n':
                    raise Abort('missing-service')
                check()
                options = [*common, *users, '--ssh-pid', str(args.ssh_pid), '--app-host', args.app_host,
                           '--server-uuid', str(args.server_uuid), '--customers', '--streams', '--storefront',
                           '--stagger', 'candidate', '--rps', str(args.users // 10), '--seconds', str(args.seconds)]
                with (directory / 'private.jsonl').open('xb') as data:
                    driver = start_driver(options, data, err)
                    try:
                        success = follow(driver, check, exchange) == 0
                    finally:
                        try:
                            driver.stdin.close()
                        except BrokenPipeError:
                            pass
        finally:
            for process in processes:
                if process.poll() is not None:
                    success = False
                else:
                    process.terminate()
            for process in processes:
                try:
                    if process.wait(timeout=10) != 0:
                        success = False
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                    success = False
    if not success or any((directory / name).exists() for name in ('stop', 'fault')):
        raise Abort('unsuccessful-run')


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('role', choices=('service', 'load'))
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true', required=True)
    parser.add_argument('--users', type=int, required=True)
    parser.add_argument('--seconds', type=int, choices=(60, 180, 900, 1800), required=True)
    parser.add_argument('--app-host')
    parser.add_argument('--ssh-pid', type=int)
    parser.add_argument('--server-uuid', type=UUID, required=True)
    args = parser.parse_args()
    if not 200 <= args.users <= 10000 or args.users % 20:
        parser.error('invalid scale')
    private = (args.app_host, args.ssh_pid)
    if (args.role == 'load' and not all(private)) or (args.role == 'service' and any(private)):
        parser.error('load host requires all three private arguments')
    if os.name != 'posix':
        parser.error('run on Linux')
    os.umask(0o077)

    def stop(*_):
        raise Abort('interrupted')

    signal.signal(signal.SIGHUP, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        run(args)
    except (OSError, Abort, subprocess.SubprocessError) as failure:
        print(str(failure) if isinstance(failure, Abort) else 'watch-error', file=sys.stderr)
        return 1
    print('done', flush=True)
    return 0


if __name__ == '__main__':
    if sys.argv[1:2] == ['--leased-driver']:
        sys.exit(leased([sys.executable, '-B', '-u', HERE / 'capacity.py', *sys.argv[2:]]))
    sys.exit(main())
