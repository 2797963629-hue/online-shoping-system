"""Control one isolated private-network run from a third, trusted workstation.

Only fixed commands are sent over the two pinned SSH sessions. The independent
DB tunnel must already be running on the load host. No retries or resizing.
"""
import argparse
import json
from pathlib import Path
from queue import Empty, Queue
import re
import shlex
import subprocess
import sys
from threading import Thread
from time import sleep
from uuid import UUID

from split_preflight import private_ipv4
from verify_capacity_release import decode, verify_evidence, verify_monitor
from verify_split_release import verify_guard, verify_stream_windows


class Stop(Exception):
    pass


class Channel:
    """A reader thread per pipe also works on Windows where select requires sockets."""
    def __init__(self, command):
        self.lines = Queue(maxsize=4)
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL)

        def reader():
            try:
                for raw in iter(lambda: self.process.stdout.readline(16), b''):
                    if raw not in (b'ok\n', b'done\n'):
                        break
                    self.lines.put(raw[:-1].decode('ascii'))
            finally:
                self.lines.put(None)

        self.thread = Thread(target=reader, daemon=True)
        self.thread.start()

    def read(self):
        try:
            answer = self.lines.get(timeout=8)
        except Empty:
            raise Stop('timeout') from None
        if answer is None:
            raise Stop('closed')
        return answer

    def send(self, line):
        self.process.stdin.write((line + '\n').encode('ascii'))
        self.process.stdin.flush()

    def wait(self):
        return self.process.wait(timeout=12)

    def close(self):
        try:
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.wait()
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.thread.join(timeout=1)
        self.process.stdout.close()


def pair(start, delay=0.5):
    service = start('service')
    try:
        if service.read() != 'ok':
            raise Stop('no service')
        load = start('load')
        try:
            while load.read() == 'ok':
                service.send('ok')
                if service.read() != 'ok':
                    raise Stop('service failed')
                load.send('ok')
                sleep(delay)
            service.send('finish')
            if service.read() != 'done' or load.wait() or service.wait():
                raise Stop('bad exit')
        finally:
            load.close()
    finally:
        service.close()


ERRORS = (Stop, OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, RecursionError)


def exercise(drive, audit):
    result = dict(driver=False)
    try:
        drive()
        result['driver'] = True
    except ERRORS:
        pass
    finally:
        for role in ('service', 'load'):
            try:
                passed = audit(role)
            except ERRORS:
                passed = False
            result['database' + role.capitalize()] = passed
    return result


def parse(argv):
    p = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    for key in ('service', 'load', 'work-dir', 'run', 'app-host', 'commit'):
        p.add_argument('--' + key, required=True)
    p.add_argument('--ssh-config', type=Path)
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--ssh-pid', type=int, required=True)
    p.add_argument('--server-uuid', type=UUID, required=True)
    p.add_argument('--seconds', type=int, choices=(60, 180, 900, 1800), required=True)
    p.add_argument('--users', type=int, required=True)
    p.add_argument('--isolated-test-db', action='store_true', required=True)
    args = p.parse_args(argv)
    try:
        private = private_ipv4(args.app_host)
    except ValueError:
        private = False
    if (not private or not all(re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]*', name)
                               for name in (args.service, args.load, args.run))
            or args.service.lower() == args.load.lower()
            or not re.fullmatch('(/[A-Za-z0-9_-]+)+', args.work_dir)
            or not re.fullmatch('[a-f0-9]{40}', args.commit)
            or args.ssh_pid <= 0 or not 200 <= args.users <= 10000 or args.users % 20):
        p.error('invalid host alias, private endpoint, scope, version or scale')
    return args


def watch_command(args, role, options):
    cmd = ['python3', '-B', 'tests/performance/split_watch.py', role, '--output', args.run,
           '--users', str(args.users), '--seconds', str(args.seconds), '--server-uuid', str(args.server_uuid),
           *options]
    prefix = ''
    if role == 'load':
        cmd.extend(['--ssh-pid', str(args.ssh_pid), '--app-host', args.app_host])
        prefix = ('ulimit -Sn 32768 && export GOUGO_LOAD_WORKERS=2 GOUGO_LOAD_SOCKETS=384 '
                  'GOUGO_LOAD_LIMIT=4096 GOUGO_WARM_READS=1 GOUGO_SPLIT_SETUP=1 '
                  'NODE_OPTIONS="--max-old-space-size=336 --max-semi-space-size=8" && ')
    return prefix + 'exec ' + shlex.join(cmd)


def resources(monitor, seconds, users):
    verify_monitor(monitor, seconds, users)
    verify_stream_windows(monitor, seconds)


def measure(args, report):
    def ssh(role, command):
        cfg = ['-F', str(args.ssh_config)] if args.ssh_config else []
        return ['ssh', '-T', *cfg, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
                getattr(args, role), f'cd {args.work_dir} && export PATH="$PWD/bin:$PATH" && ' + command]

    def invoke(role, command, **kw):
        return subprocess.run(ssh(role, command), capture_output=True, timeout=180, **kw)

    def client(role):
        return ['--client-config', role + '.cnf']

    def verify(role):
        cmd = ['python3', '-B', 'tests/verify_database.py', *client(role)]
        return invoke(role, shlex.join(cmd)).returncode == 0

    private = ['--server-uuid', str(args.server_uuid), '--ssh-pid', str(args.ssh_pid),
               '--app-host', args.app_host]
    common = ['--isolated-test-db', '--port', '18211']
    scale = ['--users', str(args.users), '--seconds', str(args.seconds)]
    for role in ('service', 'load'):
        invoke(role, f'test ! -e {args.run} && test "$(cat BASELINE)" = {args.commit} '
               '&& sha256sum --quiet -c SHA256SUMS', check=True)
    preflight = ['python3', '-B', 'tests/performance/split_preflight.py', *common, *private, *client('load')]
    status = invoke('load', shlex.join(preflight), check=True)
    if decode(status.stdout).get('ok') is not True:
        raise Stop('preflight')
    report['preflight'] = True

    def start(role):
        return Channel(ssh(role, watch_command(args, role, [*common, *client(role)])))

    print('Preflight passed', flush=True)
    report.update(exercise(lambda: pair(start), verify))
    for role, field, file in (('service', 'service', 'guard'), ('load', 'load', 'guard'),
                              ('service', 'monitor', 'monitor')):
        try:
            report[field] = decode(invoke(role, f'cat {args.run}/{file}.json', check=True).stdout)
        except ERRORS:
            report[field] = None
    check = ['python3', '-B', 'tests/performance/strict_evidence.py', *scale, '--workers', '2',
             '--sockets', '384', '--limit', '4096', '--warm-reads']
    proof = invoke('load', shlex.join(check) + f' < {args.run}/private.jsonl')
    report['strict'] = proof.returncode == 0
    report['evidence'] = decode(proof.stdout)
    if not all(report.get(k) is True for k in ('driver', 'databaseService', 'databaseLoad', 'strict')):
        raise Stop('incomplete run')
    for role in ('service', 'load'):
        verify_guard(report[role], args.seconds, ssh=role == 'load')
    resources(report['monitor'], args.seconds, args.users)
    if report['evidence']['passed'] is not True:
        raise Stop('incomplete sample')
    if args.users == 10000 and args.seconds != 60:
        verify_evidence(report['evidence'], args.seconds)
    report['passed'] = True


def main(argv=None):
    args = parse(argv)
    report = dict(commit=args.commit, users=args.users, seconds=args.seconds, passed=False, preflight=False)
    with args.output.open('x', encoding='utf-8') as output:
        try:
            measure(args, report)
        except ERRORS as error:
            print(str(error) if isinstance(error, Stop) else 'control or verification failed', file=sys.stderr)
        finally:
            json.dump(report, output, allow_nan=False, separators=(',', ':'))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
