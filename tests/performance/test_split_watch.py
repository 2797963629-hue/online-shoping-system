"""Offline failure injection for the two-host watchdog protocol."""
import io
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import split_watch as watch


class WatchTest(unittest.TestCase):
    def setUp(self):
        sigkill = patch.object(watch.signal, 'SIGKILL', 9, create=True)
        sigkill.start()
        self.addCleanup(sigkill.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.run = Path(tmp.name)
        (self.run / 'ready').touch()
        (self.run / 'fault.pulse').touch()
        self.guard, self.monitor = Mock(), Mock()
        self.guard.poll.return_value = self.monitor.poll.return_value = None

    def check(self):
        watch.healthy(self.run, [self.guard, self.monitor])

    def test_all_live(self):
        self.check()

    def test_first_probe_and_stale_probe(self):
        pulse = self.run / 'fault.pulse'
        os.utime(pulse, (1, 1))
        with self.assertRaises(watch.Abort):
            self.check()
        pulse.unlink()
        with self.assertRaises(watch.Abort):
            self.check()
        watch.healthy(self.run, [self.guard])

    def test_kill_workers_even_if_leader_quits(self):
        job = Mock(pid=553)
        job.poll.return_value = None
        with patch.object(watch.os, 'killpg', create=True) as kill, \
                patch.object(watch.time, 'sleep'), patch.object(watch.signal, 'SIGKILL', 9, create=True):
            with self.assertRaises(watch.Abort):
                watch.follow(job, self.check, lambda: b'')
            self.assertIn((553, 9), [c.args for c in kill.call_args_list])

    def test_silent_probe_exit_stops_even_on_zero(self):
        self.monitor.poll.return_value = 0
        with self.assertRaises(watch.Abort):
            self.check()

    def test_marker_and_stale_guard(self):
        for name in ('stop', 'fault'):
            with self.subTest(name=name):
                (self.run / name).touch()
                with self.assertRaises(watch.Abort):
                    self.check()
                (self.run / name).unlink()
        with patch.object(watch.time, 'time', return_value=(self.run/'ready').stat().st_mtime + 4):
            with self.assertRaises(watch.Abort):
                self.check()
        (self.run / 'ready').unlink()
        with self.assertRaises(watch.Abort):
            self.check()

    def test_remote_fault_kills_driver_group(self):
        job = Mock(pid=553)
        job.poll.return_value = None
        with patch.object(watch.os, 'killpg', create=True) as kill:
            with self.assertRaises(watch.Abort):
                watch.follow(job, lambda: watch.healthy(self.run, [self.guard]), lambda: b'')
            self.assertEqual(kill.call_args_list[0].args, (553, signal.SIGTERM))
            job.wait.assert_called()

    def test_role_separation(self):
        for value in (b'finish\n', b'?', None):
            with self.subTest(value=value):
                job = Mock(pid=553)
                job.poll.return_value = None
                with patch.object(watch.os, 'killpg', create=True) as kill:
                    with self.assertRaises(watch.Abort):
                        watch.follow(job, self.check, lambda: value)
                    kill.assert_called()

    def test_fault_during_last_heartbeat_rejects_finish(self):
        job = Mock(pid=553)
        job.poll.return_value = 0
        self.guard.poll.return_value = 1
        with patch.object(watch.os, 'killpg', create=True), self.assertRaises(watch.Abort):
            watch.follow(job, self.check, lambda: b'ok\n')

    @unittest.skipUnless(os.name == 'posix', 'Linux only')
    def test_live_group_stops_on_service_fault(self):
        with subprocess.Popen([sys.executable, '-B', '-c', 'import time; time.sleep(20)'],
                              stdin=subprocess.PIPE, start_new_session=True) as child:
            def disconnect():
                (self.run / 'fault').touch()
                return b'ok\n'
            with self.assertRaises(watch.Abort):
                watch.follow(child, self.check, disconnect)
            self.assertEqual(child.poll(), -signal.SIGTERM)

    def test_driver_failure_preserved(self):
        job = Mock(pid=553)
        job.poll.side_effect = [None, 1]
        with patch.object(watch.os, 'killpg', create=True) as kill:
            self.assertEqual(watch.follow(job, self.check, lambda: b'ok\n'), 1)
            kill.assert_called()

    def test_closed_or_partial_control(self):
        with patch.object(watch.select, 'select', return_value=([], [], [])):
            with self.assertRaises(watch.Abort):
                watch.receive(io.BytesIO(b'ok\n'))
        with patch.object(watch.select, 'select', return_value=([1], [], [])):
            for raw in (b'', b'ok', b'ok\nok\n'):
                with patch.object(watch.os, 'read', return_value=raw), self.assertRaises(watch.Abort):
                    watch.receive(0)

    def test_coalesced_lease_is_one_renewal_never_a_control_message(self):
        with patch.object(watch.select, 'select', return_value=([1], [], [])):
            with patch.object(watch.os, 'read', return_value=b'ok\nok\n'):
                self.assertEqual(watch.receive(0, lease=True), b'ok\n')
            for raw in (b'finish\n', b'ok\nfinish\n', b'ok\nok', b''):
                with patch.object(watch.os, 'read', return_value=raw), self.assertRaises(watch.Abort):
                    watch.receive(0, lease=True)

    @unittest.skipUnless(sys.platform == 'linux', 'Linux only')
    def test_controller_killed_or_frozen_cannot_leave_load(self):
        for closed in (True, False):
            with self.subTest(closed=closed):
                cmd = [sys.executable, '-B', '-c',
                       'import split_watch, sys; split_watch.leased([sys.executable, "-c", '
                       '"import time; time.sleep(30)"])']
                with subprocess.Popen(cmd, stdin=subprocess.PIPE, cwd=watch.HERE,
                                      start_new_session=True) as child:
                    try:
                        child.stdin.write(b'ok\n')
                        child.stdin.flush()
                        if closed:
                            child.stdin.close()
                        self.assertEqual(child.wait(timeout=8), -signal.SIGKILL)
                    finally:
                        if child.poll() is None:
                            os.killpg(child.pid, signal.SIGKILL)

    def test_lease_wraps_driver_in_new_session(self):
        with patch.object(watch.subprocess, 'Popen') as spawn:
            watch.start_driver(['--users', '200'], 'data', 'err')
        self.assertIn('--leased-driver', spawn.call_args.args[0])
        self.assertEqual(spawn.call_args.kwargs['stdin'], subprocess.PIPE)
        self.assertIs(spawn.call_args.kwargs['start_new_session'], True)

    def test_load_watch_selects_only_the_intended_driver_and_keeps_the_lease(self):
        for scenario in ('legacy', 'precise', 'full', 'hot'):
            with self.subTest(scenario=scenario):
                output = self.run / scenario
                args = SimpleNamespace(role='load', scenario=scenario, output=output, port=18211,
                                       client_config='load.cnf', users=10000, seconds=180,
                                       app_host='10.1.2.3', server_uuid='test-id', ssh_pid=42)
                guard = Mock()
                guard.poll.return_value = None
                guard.wait.return_value = 0
                driver = Mock()
                driver.poll.return_value = 0

                def spawn(command, **kw):
                    if 'split_guard.py' in str(command[3]):
                        (output / 'ready').touch()
                        self.assertIn('--ssh-pid', command)
                        return guard
                    return driver

                with patch.object(watch.subprocess, 'Popen', side_effect=spawn) as start, \
                        patch.object(watch, 'exchange', return_value=b'ok\n'):
                    watch.run(args)
                guard.terminate.assert_called_once()
                driver.stdin.close.assert_called_once()
                cmd = start.call_args.args[0]
                self.assertEqual(cmd[4], '--leased-driver')
                self.assertTrue(start.call_args.kwargs['start_new_session'])
                self.assertEqual(start.call_args.kwargs['stdin'], subprocess.PIPE)
                for flag, expected in (('--port', '18211'), ('--users', '10000'), ('--client-config', 'load.cnf'),
                                       ('--app-host', '10.1.2.3'), ('--server-uuid', 'test-id'), ('--ssh-pid', '42')):
                    self.assertEqual(cmd[cmd.index(flag)+1], expected)
                self.assertIn('--isolated-test-db', cmd)
                self.assertEqual('--precise' in cmd, scenario == 'precise')
                self.assertEqual('--isolate' in cmd, scenario in ('precise', 'full'))
                if scenario in ('precise', 'full'):
                    self.assertEqual(start.call_args.kwargs['env']['GOUGO_DIAGNOSTICS'], str(output))
                if scenario == 'hot':
                    self.assertIn('--preconnect', cmd)
                    self.assertEqual(cmd[cmd.index('--stock')+1], '1000')
                for flag in ('--customers', '--streams', '--storefront', '--stagger', '--seconds', '--rps'):
                    self.assertEqual(flag in cmd, scenario != 'hot')

    def test_leased_runner_cannot_choose_an_arbitrary_script(self):
        for scenario in ('legacy', 'precise', 'full', 'hot'):
            with self.subTest(scenario=scenario):
                expected = 'hot_product.py' if scenario == 'hot' else 'capacity.py'
                self.assertEqual(watch.driver_command(scenario, ['--users', '10000']),
                                 [sys.executable, '-B', '-u', watch.HERE / expected, '--users', '10000'])
        with self.assertRaises(watch.Abort):
            watch.driver_command('../other-script', [])


if __name__ == '__main__':
    unittest.main()
