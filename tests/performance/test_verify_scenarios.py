"""Offline replays must not substitute a different scale, scenario, or build."""
from copy import deepcopy
import unittest

from strict_evidence import assess
from test_precise_evidence import precise_sample
from test_split_control_scenarios import scenario_data
from test_strict_evidence import lines
from test_verify_split_release import run, SHA
from verify_capacity_release import Rejected
from verify_scenarios import verify


def suite():
    runs = []
    for seconds in (180, 900, 1800):
        full = dict(run(seconds), scenario='full')
        full['evidence']['isolated'] = True
        rows = precise_sample(seconds=seconds)
        rows[-4].update(sockets=384, limit=4096)
        a = assess(lines(rows).splitlines(), 10000, seconds, 4096, 2, 384, True, True)
        runs.extend([dict(run(seconds), scenario='precise', evidence=a), full])
    burst = dict(scenario_data('hot'), scenario='hot')
    del burst['seconds'], burst['evidence']['cookie']
    runs.append(burst)
    return dict(topology='ecs-private-split', commit=SHA, runs=runs)


class Suite(unittest.TestCase):
    def test_replay_only_all_seven_passed_runs(self):
        data = suite()
        verify(data)
        for change in (
            lambda runs: runs.pop(),
            lambda runs: runs.append(runs[0]),
            lambda runs: runs[0].update(scenario='full'),
            lambda runs: runs[0]['evidence']['precise'].update(skipped=0),
            lambda runs: runs[2]['evidence']['reconciliation'].update(receipt_rows=7499),
            lambda runs: runs[1]['evidence'].pop('isolated'),
            lambda runs: runs[3].update(commit='a' * 40),
            lambda runs: runs[4]['service'].update(minAvailableMiB=319),
            lambda runs: runs[5].update(databaseLoad=False),
            lambda runs: runs[-1]['evidence']['final'].update(remaining=1),
            lambda runs: runs[-1].update(seconds=180),
        ):
            damaged = deepcopy(data)
            change(damaged['runs'])
            with self.assertRaises(Rejected):
                verify(damaged)
