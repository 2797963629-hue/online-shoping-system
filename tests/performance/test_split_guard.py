"""双机保护离线回归，使用临时目录模拟 Linux /proc。"""
import json
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import split_guard


class GuardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.output = self.base / 'summary'
        self.stop = self.base / 'stop'
        self.ready = self.base / 'ready'
        self.fault = self.base / 'fault'
        self.args = ['--output', str(self.output), '--stop-file', str(self.stop),
                     '--ready-file', str(self.ready), '--fault-file', str(self.fault),
                     '--seconds', '5']
        self.proc = self.base / 'proc'
        self.proc.mkdir()
        self.memory(500 * 1024)
        self.cpu(0)

    def memory(self, kib):
        (self.proc / 'meminfo').write_text(f'MemFree: 1 kB\nMemAvailable: {kib} kB\n')

    def cpu(self, tick):
        (self.proc / 'stat').write_text(
            f'cpu  {100 + 20*tick} 0 {100 + 10*tick} {700 + 50*tick} {10*tick} 0 0 '
            f'{100 + 10*tick} {100 + 10*tick} 0\ncpu0 1 2 3 4\ncpu1 1 2 3 4\n')

    def ssh(self, start=70, state='S', name='ssh'):
        folder = self.proc / '7654321'
        folder.mkdir(exist_ok=True)
        (folder / 'stat').write_text(f'7654321 ({name}) {state} ' + '0 ' * 18 + f'{start} 0 0\n')

    def simulate(self, on_tick=None, *, stalled=False):
        now = 0

        def advance(seconds):
            nonlocal now
            self.assertEqual(seconds, 1)
            self.assertTrue(self.ready.exists())
            now += 4 if stalled else 1
            self.assertLessEqual(now, 6)
            self.cpu(now)
            if on_tick:
                on_tick(now)

        clock = SimpleNamespace(monotonic=lambda: now, sleep=advance)
        with patch.object(split_guard, 'PROC', self.proc), patch.object(split_guard, 'time', clock):
            code = split_guard.main(self.args)
        report = json.loads(self.output.read_text())
        self.assertEqual(code == 0, report['ok'])
        self.assertEqual(self.stop.exists(), not report['ok'])
        if self.stop.exists():
            self.assertEqual(self.stop.read_text().strip(), report['reason'])
        return report

    def test_sigterm_collects_cpu_deltas_and_accepts_exactly_320_mib(self):
        def update(tick):
            if tick == 1:
                self.memory(320 * 1024)
            if tick == 2:
                self.memory(450 * 1024)
                (self.proc / 'stat').write_text('cpu 180 0 130 770 10 0 0 110 110 0\ncpu0 1\ncpu1 1\n')
                signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)

        result = self.simulate(update)
        self.assertTrue(result['ok'])
        self.assertIs(result.get('sshMonitored'), False)
        self.assertEqual(result['samples'], 3)
        self.assertEqual(result['minAvailableMiB'], 320)
        self.assertEqual(result['peakCpuBusyPct'], 80)
        self.assertEqual(result['avgCpuBusyPct'], 60)
        self.assertEqual(result['avgCpuStealPct'], 5)
        self.assertEqual(result['logicalCpus'], 2)

    def test_low_at_start_never_ready(self):
        self.memory(319 * 1024)
        result = self.simulate()
        self.assertFalse(self.ready.exists())
        self.assertEqual(result['reason'], 'low-memory')
        self.assertEqual(result['minAvailableMiB'], 319)

    def test_one_kib_below_threshold_stops_before_rounding(self):
        result = self.simulate(lambda _: self.memory(320 * 1024 - 1))
        self.assertEqual(result['reason'], 'low-memory')
        self.assertEqual(result['samples'], 2)
        self.assertLess(result['minAvailableMiB'], 320)

    def test_missing_sensor_cannot_be_reported_as_success(self):
        result = self.simulate(lambda _: (self.proc / 'meminfo').write_text('MemFree: 999999 kB'))
        self.assertEqual(result['reason'], 'sample-error')
        self.assertEqual(result['samples'], 1)

    def test_invalid_cpu_counters_prevent_startup(self):
        (self.proc / 'stat').write_text('cpu 100 invalid\n')
        self.assertEqual(self.simulate()['reason'], 'sample-error')
        self.assertFalse(self.ready.exists())

    def test_guard_timeout_is_failure(self):
        self.assertEqual(self.simulate()['reason'], 'timeout')

    def test_sigterm_arriving_before_last_sleep_ends_is_normal(self):
        self.args[-1] = '1'
        now = 0

        def sleep(_):
            nonlocal now
            now = .75
            signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)
            self.cpu(1)
            now = 1

        clock = SimpleNamespace(monotonic=lambda: now, sleep=sleep)
        with patch.object(split_guard, 'PROC', self.proc), patch.object(split_guard, 'time', clock):
            self.assertEqual(split_guard.main(self.args), 0)
        self.assertFalse(self.stop.exists())

    def test_stale_ready_cannot_be_reused(self):
        self.ready.write_text('old')
        self.assertEqual(self.simulate()['reason'], 'stale-marker')
        self.assertEqual(self.ready.read_text(), 'old')

    def test_removed_heartbeat_is_a_monitor_failure(self):
        self.assertEqual(self.simulate(lambda _: self.ready.unlink())['reason'], 'sample-error')

    def test_refuses_to_clobber_previous_output(self):
        self.output.write_text('prior-report')
        self.assertNotEqual(split_guard.main(self.args), 0)
        self.assertFalse(self.ready.exists())
        self.assertEqual(self.stop.read_text().strip(), 'output-error')
        self.assertEqual(self.output.read_text(), 'prior-report')

    def test_ctrl_c_is_failure(self):
        def interrupt(_):
            signal.getsignal(signal.SIGINT)(signal.SIGINT, None)
        self.assertEqual(self.simulate(interrupt)['reason'], 'interrupted')

    def test_process_stall_invalidates_heartbeat(self):
        self.assertEqual(self.simulate(stalled=True)['reason'], 'monitor-stalled')

    def test_monitor_fault_beats_normal_shutdown(self):
        def update(_):
            self.fault.touch()
            signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)
        self.assertEqual(self.simulate(update)['reason'], 'monitor-fault')

    def test_reports_ssh_monitoring_on_success_without_pid(self):
        self.ssh()
        self.args.extend(['--ssh-pid', '7654321'])
        result = self.simulate(lambda _: signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None))
        self.assertTrue(result['ok'])
        self.assertIs(result.get('sshMonitored'), True)
        self.assertNotIn('7654321', self.output.read_text())

    def test_ssh_does_not_accept_reused_pid(self):
        self.ssh()
        self.args.extend(['--ssh-pid', '7654321'])
        result = self.simulate(lambda _: self.ssh(start=71))
        self.assertEqual(result['reason'], 'tunnel-lost')
        self.assertIs(result.get('sshMonitored'), True)
        self.assertEqual(result['samples'], 1)
        self.assertNotIn('7654321', self.output.read_text() + self.stop.read_text())

    def test_zombie_tunnel_never_ready(self):
        self.ssh(state='Z')
        self.args.extend(['--ssh-pid', '7654321'])
        self.assertEqual(self.simulate()['reason'], 'tunnel-lost')
        self.assertFalse(self.ready.exists())

    def test_tunnel_process_disappears_after_ready(self):
        self.ssh()
        self.args.extend(['--ssh-pid', '7654321'])
        result = self.simulate(lambda _: (self.proc / '7654321' / 'stat').unlink())
        self.assertEqual(result['reason'], 'tunnel-lost')
        self.assertEqual(result['samples'], 1)

    def test_ssh_rejects_wrong_process(self):
        self.ssh(name='unrelated')
        self.args.extend(['--ssh-pid', '7654321'])
        self.assertEqual(self.simulate()['reason'], 'tunnel-lost')
        self.assertFalse(self.ready.exists())

    def test_existing_fault_never_announces_ready_or_leaks_detail(self):
        self.fault.write_text('private-fault-detail')
        result = subprocess.run([sys.executable, '-B', str(Path(__file__).with_name('split_guard.py')),
                                 *self.args], capture_output=True, text=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.ready.exists())
        self.assertTrue(self.stop.is_file())
        self.assertEqual(json.loads(self.output.read_text())['reason'], 'monitor-fault')
        self.assertNotIn('private-fault-detail', str(result.stdout) + str(result.stderr)
                         + self.stop.read_text() + self.output.read_text())


if __name__ == '__main__':
    unittest.main()
