"""Synthetic split-host records. Exercise the actual strict evidence and release gates."""
from copy import deepcopy
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from test_verify_capacity_release import SHA, job, set_field
from verify_split_release import verify


SCRIPT = Path(__file__).with_name('verify_split_release.py')


def run(seconds):
    fixture = job(seconds)
    monitor = fixture['monitor']
    burst = dict(samples=10, spanMs=9000, avgCpuBusyPct=65.3, poolAcquisitions=100,
                 avgPoolAcquireNanos=58, rowLockWaits=1, rowLockTimeMs=5,
                 peakPoolPending=1, peakPoolActive=8)
    monitor['burstStreams'] = burst
    monitor['fullStreams'] = dict(burst, samples=seconds // 3 + 7, spanMs=seconds * 1000 - 4500,
                                  poolAcquisitions=100000, rowLockWaits=2)
    guard = dict(ok=True, reason='terminated', samples=seconds + 41, minAvailableMiB=320.0,
                 logicalCpus=4, avgCpuBusyPct=72.1, avgCpuStealPct=0.1, peakCpuBusyPct=99.99)
    return dict(commit=SHA, users=10000, seconds=seconds, driver=True, strict=True, passed=True,
                evidence=fixture['evidence'], monitor=monitor,
                service=dict(guard, sshMonitored=False), load=dict(guard, sshMonitored=True),
                preflight=True, databaseService=True, databaseLoad=True, note='isolated')


def release():
    return dict(commit=SHA, topology='ecs-private-split', runs=[run(t) for t in (180, 900, 1800)])


class SplitRelease(unittest.TestCase):
    def check_cli(self, raw, code):
        with TemporaryDirectory() as root:
            path = Path(root) / 'evidence.json'
            path.write_text(raw, encoding='utf8')
            command = [sys.executable, '-B', str(SCRIPT), str(path)]
            proc = subprocess.run(command, capture_output=True, text=True, timeout=10)
        self.assertEqual(proc.returncode, code, proc.stderr)
        self.assertNotIn('private-secret', proc.stdout + proc.stderr)
        self.assertIs(json.loads(proc.stdout)['ok'], code == 0)

    def test_cli_accepts_a_complete_split_export_only(self):
        raw = json.dumps(release())
        self.check_cli(raw, 0)
        self.check_cli(raw.replace('"preflight": true', '"preflight": false, "preflight": true'), 1)
        self.check_cli('{"private-secret": NaN}', 1)
        self.check_cli(raw.replace('ecs-private-split', 'private-secret'), 1)
        self.check_cli(raw.replace('"databaseLoad": true', '"databaseLoad": false'), 1)
        self.check_cli(raw.replace('"databaseService": true', '"databaseService": 1'), 1)

    def reject(self, changes):
        original = release()
        verify(original)
        for path, value in changes.items():
            with self.subTest(path=path):
                data = deepcopy(original)
                set_field(data, path, value)
                with self.assertRaises(ValueError):
                    verify(data)

    def test_requires_the_three_distinct_windows_at_one_commit(self):
        self.reject({'commit': 'invalid', 'runs': [], 'runs.2.commit': 'b' * 40,
                     'runs.0.seconds': 180.0, 'runs.2.preflight': False,
                     'runs.0.databaseService': False, 'runs.1.databaseLoad': False,
                     'runs.1.service': None, 'runs.2.monitor': {}})
        data = release()
        data['runs'][1] = run(180)
        with self.assertRaises(ValueError):
            verify(data)

    def test_rechecks_original_thresholds_even_with_success_flags(self):
        self.reject({'runs.0.evidence.stream.disconnected': 1,
                     'runs.0.evidence.minutes.2.refresh.p95': 301,
                     'runs.1.evidence.minutes.14.base.p99': 1001,
                     'runs.1.evidence.reconciliation.receipts_match': False,
                     'runs.2.evidence.minutes.29.confirmed': 499,
                     'runs.2.evidence.catalog.initial': 9999,
                     'runs.2.evidence.driver_config.sockets': 640,
                     'runs.1.monitor.failedSamples': 1,
                     'runs.0.monitor.poolDelta.poolTimeouts': 1,
                     'runs.1.monitor.linux.minAvailableMiB': 319})

    def test_controller_must_record_each_run_identity_and_success(self):
        self.reject({'runs.0.users': 9999, 'runs.1.users': 10000.0,
                     'runs.0.driver': False, 'runs.1.strict': False, 'runs.2.passed': False,
                     'runs.2.driver': 1, 'runs.0.strict': 1, 'runs.1.passed': 1})
        for field in ('commit', 'users', 'driver', 'strict', 'passed'):
            with self.subTest(missing=field):
                data = release()
                del data['runs'][1][field]
                with self.assertRaises(ValueError):
                    verify(data)

    def test_requires_both_live_guards_with_matching_tunnel_roles(self):
        self.reject({'runs.0.service.sshMonitored': True, 'runs.1.load.sshMonitored': False,
                     'runs.0.service.ok': False, 'runs.1.load.reason': 'tunnel-lost',
                     'runs.2.load.samples': 1799, 'runs.1.service.samples': 899,
                     'runs.2.service.minAvailableMiB': 319.9999, 'runs.1.load.minAvailableMiB': 0,
                     'runs.2.load.logicalCpus': 0, 'runs.1.service.avgCpuStealPct': 73,
                     'runs.1.load.avgCpuBusyPct': 100, 'runs.0.service.peakCpuBusyPct': 101})

    def test_monitor_cannot_pass_with_only_a_peak_or_contradictory_deltas(self):
        self.reject({'runs.0.monitor.fullStreams.spanMs': 173999,
                     'runs.1.monitor.fullStreams.samples': 3,
                     'runs.1.monitor.burstStreams.spanMs': 10000,
                     'runs.2.monitor.burstStreams.samples': 1,
                     'runs.0.monitor.fullStreams.avgCpuBusyPct': None,
                     'runs.1.monitor.burstStreams.rowLockWaits': 5,
                     'runs.2.monitor.fullStreams.poolAcquisitions': 800001,
                     'runs.2.monitor.fullStreams.peakPoolActive': 11})


if __name__ == '__main__':
    unittest.main()
