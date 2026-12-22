"""Recheck all seven ECS results offline. Integrity of the source is a separate check."""
import argparse
import json
from pathlib import Path
import re
import sys

from hot_evidence import assess
from split_control import hot_resources
from verify_capacity_release import (MAX_BYTES, WINDOWS, Rejected, decode, expect, require,
                                     verify_evidence, verify_monitor)
from verify_split_release import verify_guard, verify_stream_windows


def verify_run(row, commit):
    expect(row, commit=commit, users=10000, driver=True, strict=True, passed=True,
           preflight=True, databaseService=True, databaseLoad=True)
    scene = row['scenario']
    proof = row['evidence']
    hot = scene == 'hot'
    seconds = None if hot else row['seconds']
    for host in ('service', 'load'):
        verify_guard(row[host], max(2, int(proof['prepare_ms'] / 1000 * 0.9)) if hot else seconds, ssh=host == 'load')
    if hot:
        require('seconds' not in row, 'duration on burst')
        hot_resources(row['monitor'], proof['prepare_ms'])
        require(assess(proof)['passed'], 'burst evidence')
    else:
        require(scene in ('precise', 'full') and seconds in WINDOWS.values(), 'mixed scenario')
        expect(proof, isolated=True)
        require(('precise' in proof) == (scene == 'precise'), 'audience')
        verify_evidence(proof, seconds, precise=scene == 'precise')
        verify_monitor(row['monitor'], seconds)
        verify_stream_windows(row['monitor'], seconds)
    return scene, seconds


def verify(data):
    try:
        expect(data, topology='ecs-private-split')
        require(re.fullmatch('[0-9a-f]{40}', data['commit']), 'commit')
        expected = {(s, t) for s in ('precise', 'full') for t in WINDOWS.values()} | {('hot', None)}
        runs = data['runs']
        require(type(runs) is list and len(runs) == len(expected), 'seven distinct samples required')
        for row in runs:
            key = verify_run(row, data['commit'])
            require(key in expected, 'duplicate or unknown sample')
            expected.remove(key)
    except (AttributeError, KeyError, TypeError, IndexError, OverflowError) as error:
        raise Rejected('malformed evidence') from error


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('report', type=Path)
    args = parser.parse_args()
    try:
        with args.report.open('rb') as stream:
            raw = stream.read(MAX_BYTES + 1)
        require(len(raw) <= MAX_BYTES, 'size')
        data = decode(raw)
        verify(data)
    except (ValueError, OSError, RecursionError, OverflowError) as error:
        print(json.dumps(dict(ok=False, reason=str(error) if isinstance(error, Rejected) else 'invalid export')))
        return 1
    print(json.dumps(dict(ok=True, commit=data['commit'], runs=7)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
