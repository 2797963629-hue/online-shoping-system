"""Sample an isolated deployment on the local service host until SIGTERM."""
import argparse
from configparser import Error as ConfigError
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
from tempfile import NamedTemporaryFile
from threading import Event
from time import monotonic
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener
from uuid import UUID

from operations_probe import OPS, Session, snapshot, target
from helpers import NoRedirect
from restore_probe import IDENTITY, Instance, client


DEFAULT_USERS = 10000
POOL = ('poolAcquisitions', 'poolAcquireNanos', 'poolTimeouts')
MAXIMUM = 'poolAcquireMaxNanos'
PEAKS = ('poolPending', 'poolActive', 'poolMax', 'heapUsedBytes', 'heapMaxBytes', 'activeStreams',
         'requests60s', 'errors60s', 'slowRequests60s', 'slowSql60s', 'overdueGroups', MAXIMUM)
MYSQL = ('Innodb_row_lock_waits', 'Innodb_row_lock_time', 'Slow_queries')
QUERY = IDENTITY + """
SHOW GLOBAL STATUS WHERE Variable_name IN
    ('Innodb_row_lock_waits','Innodb_row_lock_time','Slow_queries','Uptime');
"""


def parse_mysql(raw, port):
    identity, *rows = raw.splitlines()
    reported, version, uid, schemas, lab = identity.split('\t')
    if (reported != str(port) or not version.startswith('8.4.') or schemas != '1' or lab != '1'):
        raise ValueError
    data = {'uuid': str(UUID(uid))}
    for row in rows:
        name, value = row.split('\t')
        if name in data or name not in (*MYSQL, 'Uptime') or not re.fullmatch('[0-9]+', value):
            raise ValueError
        data[name] = int(value)
    if len(rows) != len(MYSQL) + 1:
        raise ValueError
    return data


def parse_linux(stat, memory):
    # The guest columns are already included in user/nice. Exclude idle and iowait.
    fields = stat.splitlines()[0].split()
    available = re.search(r'^MemAvailable:\s+([0-9]+) kB$', memory, re.MULTILINE)
    if not available or len(fields) < 9 or fields[0] != 'cpu':
        raise ValueError
    ticks = list(map(int, fields[1:9]))
    if min(ticks) < 0:
        raise ValueError
    return sum(ticks), sum(ticks) - ticks[3] - ticks[4], int(available[1]) // 1024


class LocalAdmin(Session):
    def send(self, path, body=None, method=None):
        if path == '/api/session':
            # Bound the login too. Keep the shared fixture's user and session contract.
            self.client = build_opener(ProxyHandler({}), HTTPCookieProcessor(), NoRedirect())
            request = Request(self.base + path, data=json.dumps(body).encode('utf8'),
                              headers={'Content-Type': 'application/json'})
            with self.client.open(request, timeout=2) as response:
                return response.status, json.load(response)
        return super().send(path, body, method)


def make_reader(args):
    config = args.client_config
    if config.is_symlink() or not config.is_file() or (
            os.name == 'posix' and config.stat().st_mode & 0o077):
        raise ValueError
    try:
        port, _ = client(config)
    except ConfigError:
        raise ValueError from None
    if port == args.port:
        raise ValueError
    instance = Instance(argparse.Namespace(mysql='mysql'), config, port)
    command = [instance.mysql, *instance.options, '--connect-timeout=1', '--batch',
               '--raw', '-N', '--skip-reconnect']
    admin = None

    def read():
        nonlocal admin
        # One bounded read-only invocation per sample. run() kills and reaps on timeout.
        child = subprocess.run(command, input=QUERY, text=True, encoding='utf8', check=True,
                               timeout=2, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        db = parse_mysql(child.stdout, port)
        if admin is None:
            admin = LocalAdmin(args.port, 'shop_admin')
        with admin.client.open(admin.base + OPS, timeout=2) as response:
            app = json.load(response)
        linux = parse_linux(Path('/proc/stat').read_text(), Path('/proc/meminfo').read_text())
        return app, db, linux

    return read


class StreamWindow:
    """Use sampled boundaries, not the driver's nominal duration or start time."""
    def __init__(self):
        self.first = self.last = None
        self.samples = 0
        self.peaks = dict.fromkeys(('poolPending', 'poolActive'))
        self.unknown = set()

    def observe(self, elapsed, data):
        if self.first is None:
            self.start = elapsed
            self.first = data
        self.end = elapsed
        self.last = data
        self.samples += 1
        for key in ('poolAcquisitions', 'poolAcquireNanos', *self.peaks):
            if data[key] is None:
                self.unknown.add(key)
            elif key in self.peaks:
                self.peaks[key] = max(self.peaks[key] or 0, data[key])

    def report(self, complete):
        usable = complete and self.samples >= 2 and self.end > self.start

        def delta(key):
            return self.last[key] - self.first[key] if usable and key not in self.unknown else None

        ticks = delta('total')
        acquired, nanos = delta('poolAcquisitions'), delta('poolAcquireNanos')
        return dict(samples=self.samples, spanMs=self.end - self.start if usable else None,
                    avgCpuBusyPct=round(100 * delta('busy') / ticks, 2) if ticks else None,
                    poolAcquisitions=acquired,
                    avgPoolAcquireNanos=round(nanos / acquired, 2) if acquired and nanos is not None else None,
                    rowLockWaits=delta('Innodb_row_lock_waits'), rowLockTimeMs=delta('Innodb_row_lock_time'),
                    peakPoolPending=None if 'poolPending' in self.unknown else self.peaks['poolPending'],
                    peakPoolActive=None if 'poolActive' in self.unknown else self.peaks['poolActive'])


class Aggregate:
    """Keep a bounded working set. A gap makes deltas unavailable, never zero."""
    def __init__(self, users=DEFAULT_USERS, minimum_mib=0, server_uuid=None):
        self.users = users
        self.minimum_mib = minimum_mib
        self.server_uuid = server_uuid
        self.samples = self.failures = self.burst = self.elapsed = 0
        self.ready = self.first = self.last = None
        self.peaks = dict.fromkeys(PEAKS)
        self.burst_peaks = dict.fromkeys(PEAKS)
        self.min_available = self.peak_cpu = None
        self.unknown = set()
        self.full_streams = StreamWindow()
        self.burst_streams = StreamWindow()

    def observe(self, elapsed, app, db, host):
        self.available = free = host[2]
        self.min_available = free if self.min_available is None else min(free, self.min_available)
        if free < self.minimum_mib or (self.server_uuid is not None and db['uuid'] != self.server_uuid):
            raise ValueError
        data = snapshot(app)
        for key in (*POOL, MAXIMUM):
            value = app.get(key)
            if value is not None and (type(value) is not int or value < 0):
                raise ValueError
            data[key] = value
        data.update({key: db[key] for key in (*MYSQL, 'Uptime', 'uuid')})
        data['total'], data['busy'] = host[:2]
        if self.last:
            # Uptime rounds down to whole seconds. Detect a replacement even
            # when the new process has already exceeded the initial counter.
            wall = data['sampledAt'] - self.first['sampledAt']
            uptime = (data['uptimeSeconds'] - self.first['uptimeSeconds']) * 1000
            if data['uuid'] != self.last['uuid'] or abs(wall - uptime) > 1000:
                raise ValueError
            for key in (*MYSQL, *POOL, MAXIMUM, 'Uptime', 'uptimeSeconds', 'total', 'busy'):
                if data[key] is not None and self.last[key] is not None and data[key] < self.last[key]:
                    raise ValueError
            ticks = data['total'] - self.last['total']
            if ticks:
                self.peak_cpu = max(self.peak_cpu or 0, 100 * (data['busy'] - self.last['busy']) / ticks)
        self.first = self.first or data
        self.last = data
        self.samples += 1
        self.elapsed = elapsed
        full = data['activeStreams'] >= self.users
        if self.ready is None and full:
            self.ready = elapsed
        burst = self.in_burst(elapsed)
        self.burst += int(burst)
        if full:
            self.full_streams.observe(elapsed, data)
            if burst:
                self.burst_streams.observe(elapsed, data)
        self.unknown.update(k for k in POOL if data[k] is None)
        for key in PEAKS:
            if data[key] is not None:
                self.peaks[key] = max(self.peaks[key] or 0, data[key])
                if burst:
                    self.burst_peaks[key] = max(self.burst_peaks[key] or 0, data[key])

    def point(self):
        # Explicit numeric fields only. Never serialize raw SQL or admin responses.
        keys = ('sampledAt', 'total', 'busy', *MYSQL, *POOL, *PEAKS)
        return dict({k: self.last[k] for k in keys}, availableMiB=self.available)

    def in_burst(self, elapsed):
        return self.ready is not None and elapsed - self.ready < 10000

    def report(self):
        complete = self.samples >= 2 and not self.failures

        def delta(keys):
            return {k: self.last[k] - self.first[k] if complete and k not in self.unknown else None
                    for k in keys}

        cpu = None if self.peak_cpu is None else round(self.peak_cpu, 2)
        return dict(ok=complete, samples=self.samples, failedSamples=self.failures,
                    durationMs=self.elapsed, readyAtMs=self.ready, burstSamples=self.burst,
                    fullStreams=self.full_streams.report(complete), burstStreams=self.burst_streams.report(complete),
                    peaks=self.peaks, burstPeaks=self.burst_peaks, poolDelta=delta(POOL),
                    mysqlDelta=delta(MYSQL), linux=dict(minAvailableMiB=self.min_available,
                                                      peakCpuBusyPct=cpu))


def pulse_path(fault):
    return fault.with_name(fault.name + '.pulse')


def update_pulse(path, identity):
    if identity is None:
        with path.open('xb') as marker:
            return os.fstat(marker.fileno())
    if not os.path.samestat(identity, path.lstat()):
        raise ValueError
    # Do not recreate a missing pulse or follow a replacement symlink.
    os.utime(path, follow_symlinks=os.utime not in os.supports_follow_symlinks)
    return identity


def watch(read, stopped, users=DEFAULT_USERS, fault_file=None, server_uuid=None, samples=None):
    start = monotonic()
    agg = Aggregate(users, minimum_mib=320 if fault_file is not None else 0, server_uuid=server_uuid)
    pulse = pulse_path(fault_file) if fault_file is not None else None
    identity = None
    while True:
        final = stopped.is_set()
        before = monotonic()
        elapsed = round((before - start) * 1000)
        try:
            agg.observe(elapsed, *read())
            if samples is not None:
                print(json.dumps(agg.point(), allow_nan=False), file=samples, flush=True)
            if pulse is not None:
                identity = update_pulse(pulse, identity)
        except Exception:
            # Neither SQL errors nor HTTP exceptions are safe for the artifact.
            agg.failures += 1
            if agg.failures == 1 and fault_file is not None:
                # The external guard polls for existence. Keep sampling until
                # SIGTERM so the normal final report also records any gaps.
                try:
                    with fault_file.open('xb') as flag:
                        flag.write(b'sample-failed\n')
                except FileExistsError:
                    # A concurrent creator may already have signalled the guard.
                    final = final or not fault_file.exists()
                except OSError:
                    # If signalling is impossible, publish the incomplete report
                    # and exit nonzero so the supervisor detects the lost monitor.
                    final = True
        if final:
            agg.elapsed = round((monotonic() - start) * 1000)
            return agg.report()
        interval = 1 if agg.in_burst(elapsed) else 3
        stopped.wait(max(0.1, interval - (monotonic() - before)))


def write_report(output, data):
    with NamedTemporaryFile('w', dir=output.parent, encoding='utf8', delete=False) as handle:
        tmp = Path(handle.name)
        try:
            json.dump(data, handle, allow_nan=False, separators=(',', ':'))
            handle.write('\n')
            handle.close()
            os.replace(tmp, output)
        finally:
            tmp.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--client-config', required=True, type=Path)
    parser.add_argument('--server-uuid', help='require the independently verified MySQL server UUID on every sample')
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--users', type=int, default=DEFAULT_USERS,
                        help='target number of active SSE streams (default: %(default)s)')
    parser.add_argument('--fault-file', type=Path,
                        help='refresh FILE.pulse on success and signal FILE on failures or memory below 320 MiB',
                        metavar='FILE')
    args = parser.parse_args(argv)
    if not 20 <= args.users <= 10000 or args.users % 20:
        parser.error('users must be a multiple of 20 between 20 and 10000')
    if args.server_uuid is not None:
        try:
            args.server_uuid = str(UUID(args.server_uuid))
        except ValueError:
            parser.error('invalid MySQL server UUID')
    stopped = Event()
    previous = signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    try:
        target(args.port, args.isolated_test_db)
        if args.output.is_symlink() or args.output.resolve() == args.client_config.resolve():
            raise ValueError
        fault = args.fault_file
        if fault is not None:
            for marker in (fault, pulse_path(fault)):
                if (marker.is_symlink() or marker.exists() or not marker.parent.is_dir()
                        or marker.resolve() in (args.client_config.resolve(), args.output.resolve())):
                    raise ValueError
        if fault is None:
            result = watch(make_reader(args), stopped, args.users, fault, args.server_uuid)
        else:
            with (args.output.parent / (fault.name + '.samples.jsonl')).open('x', encoding='ascii') as samples:
                result = watch(make_reader(args), stopped, args.users, fault, args.server_uuid, samples)
        write_report(args.output, result)
        return 0 if result['ok'] else 1
    except Exception:
        print('Capacity monitor unavailable', file=sys.stderr)
        return 1
    finally:
        signal.signal(signal.SIGTERM, previous)


if __name__ == '__main__':
    sys.exit(main())
