"""Control one isolated private-network run from a third, trusted workstation.

Only fixed commands are sent over the two pinned SSH sessions. The independent
DB tunnel must already be running on the load host. No retries or resizing.
"""
import argparse
import json
from math import floor
from pathlib import Path
from queue import Empty, Queue
import re
import shlex
import subprocess
import sys
from threading import Thread
from time import sleep
from uuid import UUID

from hot_evidence import assess as assess_hot
from split_preflight import private_ipv4
from split_watch import add_scale, validate_scale
from verify_capacity_release import (decode, expect, integer, number, require,
                                     verify_evidence, verify_monitor)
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


ERRORS = (Stop, OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError,
          RecursionError, OverflowError)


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
    add_scale(p)
    p.add_argument('--isolated-test-db', action='store_true', required=True)
    args = p.parse_args(argv)
    validate_scale(p, args)
    try:
        private = private_ipv4(args.app_host)
    except ValueError:
        private = False
    if (not private or not all(re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]*', name)
                               for name in (args.service, args.load, args.run))
            or args.service.lower() == args.load.lower()
            or not re.fullmatch('(/[A-Za-z0-9_-]+)+', args.work_dir)
            or not re.fullmatch('[a-f0-9]{40}', args.commit)
            or args.ssh_pid <= 0):
        p.error('invalid host alias, private endpoint, scope, version or scale')
    return args


def watch_command(args, role, options):
    cmd = ['python3', '-B', 'tests/performance/split_watch.py', role, '--output', args.run,
           '--users', str(args.users), '--seconds', str(args.seconds), '--server-uuid', str(args.server_uuid),
           '--scenario', args.scenario, *options]
    prefix = ''
    if role == 'load':
        cmd.extend(['--ssh-pid', str(args.ssh_pid), '--app-host', args.app_host])
        prefix = 'ulimit -Sn 32768 && '
        if args.scenario != 'hot':
            prefix += ('export GOUGO_LOAD_WORKERS=2 GOUGO_LOAD_SOCKETS=384 '
                       'GOUGO_LOAD_LIMIT=4096 GOUGO_WARM_READS=1 GOUGO_SPLIT_SETUP=1 '
                       'NODE_OPTIONS="--max-old-space-size=336 --max-semi-space-size=8" && ')
    return prefix + 'exec ' + shlex.join(cmd)


def resources(monitor, seconds, users):
    verify_monitor(monitor, seconds, users)
    verify_stream_windows(monitor, seconds)


PEAKS = ('poolPending poolActive poolMax heapUsedBytes heapMaxBytes requests60s errors60s '
         'slowRequests60s slowSql60s overdueGroups poolAcquireMaxNanos')
WINDOW = ('samples spanMs avgCpuBusyPct poolAcquisitions avgPoolAcquireNanos rowLockWaits '
          'rowLockTimeMs peakPoolPending peakPoolActive')
MYSQL = 'Innodb_row_lock_time Innodb_row_lock_waits Slow_queries'


def public_health(data, kind):
    """Keep only known counters, flags and guard reasons, including on failures."""
    def values(row, names):
        if not isinstance(row, dict):
            return {}
        return {k: row[k] for k in names.split() if k in row and
                (row[k] is None or type(row[k]) in (bool, int, float))}

    if kind == 'guard':
        result = values(data, 'ok samples sshMonitored minAvailableMiB logicalCpus '
                        'avgCpuBusyPct peakCpuBusyPct avgCpuStealPct')
        reason = data['reason']
        if reason in ('terminated', 'stale-marker', 'monitor-stalled', 'timeout', 'monitor-fault',
                      'tunnel-lost', 'low-memory', 'interrupted', 'sample-error', 'output-error'):
            result['reason'] = reason
        return result
    result = values(data, 'ok samples failedSamples durationMs readyAtMs burstSamples')
    for key, names in (('fullStreams', WINDOW), ('burstStreams', WINDOW),
                       ('peaks', PEAKS + ' activeStreams'), ('burstPeaks', PEAKS + ' activeStreams'),
                       ('poolDelta', 'poolAcquisitions poolAcquireNanos poolTimeouts'),
                       ('mysqlDelta', MYSQL), ('linux', 'minAvailableMiB peakCpuBusyPct')):
        if key in data:
            result[key] = values(data[key], names)
    return result


def hot_resources(monitor, prepare_ms):
    # There is no SSE-ready timestamp or fixed measurement window in a burst.
    expect(monitor, ok=True, failedSamples=0)
    integer(monitor['samples'], 2)
    require(integer(monitor['durationMs'], 1) >= number(prepare_ms) > 0, 'preparation coverage')
    integer(monitor['linux']['minAvailableMiB'], 320)
    require(number(monitor['linux']['peakCpuBusyPct']) <= 100, 'cpu')
    expect(monitor['poolDelta'], poolTimeouts=0)
    integer(monitor['poolDelta']['poolAcquisitions'], 1)
    integer(monitor['poolDelta']['poolAcquireNanos'])
    for key in MYSQL.split():
        integer(monitor['mysqlDelta'][key])
    for key in PEAKS.split():
        integer(monitor['peaks'][key])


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
    if decode(status.stdout)['ok'] is not True:
        raise Stop('preflight')
    report['preflight'] = True

    def start(role):
        return Channel(ssh(role, watch_command(args, role, [*common, *client(role)])))

    print('Preflight passed', flush=True)
    report.update(exercise(lambda: pair(start), verify))
    for role, field, file in (('service', 'service', 'guard'), ('load', 'load', 'guard'),
                              ('service', 'monitor', 'monitor')):
        try:
            data = decode(invoke(role, f'cat {args.run}/{file}.json', check=True).stdout)
            report[field] = public_health(data, file)
        except ERRORS:
            report[field] = None
    hot = args.scenario == 'hot'
    if hot:
        # hot_product emits a single sanitized JSON document. Recheck every
        # field locally before copying anything from the load host.
        proof = invoke('load', f'cat {args.run}/private.jsonl')
        evidence = assess_hot(decode(proof.stdout))
    else:
        check = ['python3', '-B', 'tests/performance/strict_evidence.py', *scale, '--workers', '2',
                 '--sockets', '384', '--limit', '4096', '--warm-reads']
        if args.scenario in ('precise', 'full'):
            check.append('--isolate')
        if args.scenario == 'precise':
            check.append('--precise')
        proof = invoke('load', shlex.join(check) + f' < {args.run}/private.jsonl')
        evidence = decode(proof.stdout)
    report['strict'] = proof.returncode == 0 and evidence['passed'] is True
    report['evidence'] = evidence
    if not all(report.get(k) is True for k in ('driver', 'databaseService', 'databaseLoad', 'strict')):
        raise Stop('incomplete run')
    # Guard sampling is once per second. For a burst use observed preparation,
    # never the nominal 180-second scheduler argument.
    minimum_samples = max(2, floor(evidence['prepare_ms'] / 1000 * 0.9)) if hot else args.seconds
    for role in ('service', 'load'):
        verify_guard(report[role], minimum_samples, ssh=role == 'load')
    if hot:
        hot_resources(report['monitor'], evidence['prepare_ms'])
    else:
        resources(report['monitor'], args.seconds, args.users)
        if args.scenario in ('precise', 'full'):
            expect(evidence, isolated=True)
        if args.scenario == 'precise':
            verify_evidence(evidence, args.seconds, precise=True)
        elif 'precise' in evidence:
            raise Stop('wrong scenario')
        elif args.users == 10000 and args.seconds != 60:
            verify_evidence(evidence, args.seconds)
    report['passed'] = True


def main(argv=None):
    args = parse(argv)
    report = dict(commit=args.commit, users=args.users, passed=False, preflight=False)
    if args.scenario != 'legacy':
        report['scenario'] = args.scenario
    if args.scenario != 'hot':
        report['seconds'] = args.seconds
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
