"""Recheck an ECS two-host capacity export offline. This cannot authenticate its origin."""
import argparse
import json
from pathlib import Path
import re
import sys

from verify_capacity_release import (MAX_BYTES, WINDOWS, Rejected, decode, expect, integer,
                                     number, require, verify_evidence, verify_monitor)


def verify_guard(report, seconds, ssh):
    expect(report, ok=True, reason='terminated', sshMonitored=ssh)
    # The per-host guard takes a sample every second, including setup and cleanup.
    integer(report['samples'], seconds)
    integer(report['logicalCpus'], 1)
    require(number(report['minAvailableMiB']) >= 320, 'guard memory')
    require(number(report['avgCpuStealPct']) <= number(report['avgCpuBusyPct']) <=
            number(report['peakCpuBusyPct']) <= 100, 'guard cpu')


def verify_stream_windows(monitor, seconds):
    full, burst = monitor['fullStreams'], monitor['burstStreams']
    # Sampling every three seconds may miss one interval at either endpoint.
    # The driver independently proves the full, unshortened measurement time.
    require(integer(full['spanMs'], (seconds - 6) * 1000) <=
            monitor['durationMs'] - monitor['readyAtMs'], 'stream time span')
    require(integer(full['samples'], seconds // 3 - 1) <= monitor['samples'], 'stream samples')
    require(integer(burst['spanMs'], 1) < 10000 and
            integer(burst['samples'], 2) == monitor['burstSamples'] <= full['samples'],
            'stream burst')
    for window in (full, burst):
        require(number(window['avgCpuBusyPct']) <= 100, 'stream cpu')
        number(window['avgPoolAcquireNanos'])
        integer(window['poolAcquisitions'], 1)
    for key, total in (('poolAcquisitions', monitor['poolDelta']['poolAcquisitions']),
                       ('rowLockWaits', monitor['mysqlDelta']['Innodb_row_lock_waits']),
                       ('rowLockTimeMs', monitor['mysqlDelta']['Innodb_row_lock_time']),
                       ('peakPoolPending', monitor['peaks']['poolPending']),
                       ('peakPoolActive', monitor['peaks']['poolActive'])):
        require(integer(burst[key]) <= integer(full[key]) <= total, key)


def verify(data):
    try:
        expect(data, topology='ecs-private-split')
        require(re.fullmatch('[0-9a-f]{40}', data['commit']), 'commit')
        runs = data['runs']
        require(type(runs) is list and sorted(integer(r['seconds']) for r in runs)
                == sorted(WINDOWS.values()), 'three distinct windows')
        for run in runs:
            seconds = run['seconds']
            try:
                expect(run, commit=data['commit'], users=10000, driver=True, strict=True,
                       passed=True, preflight=True, databaseService=True, databaseLoad=True)
                verify_evidence(run['evidence'], seconds)
                verify_guard(run['service'], seconds, ssh=False)
                verify_guard(run['load'], seconds, ssh=True)
                verify_monitor(run['monitor'], seconds)
                verify_stream_windows(run['monitor'], seconds)
            except Rejected as error:
                raise Rejected(f'{seconds}s {error}') from error
    except (AttributeError, KeyError, TypeError, IndexError, OverflowError) as error:
        raise Rejected('malformed evidence') from error


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('path', type=Path)
    args = parser.parse_args()
    try:
        with args.path.open('rb') as source:
            data = decode(source.read(MAX_BYTES + 1))
        verify(data)
    except (ValueError, OSError, RecursionError, OverflowError) as error:
        reason = str(error) if isinstance(error, Rejected) else 'invalid or inaccessible evidence'
        print(json.dumps(dict(ok=False, reason=reason)))
        return 1
    print(json.dumps(dict(ok=True, commit=data['commit'], seconds=sorted(WINDOWS.values()))))
    return 0


if __name__ == '__main__':
    sys.exit(main())
