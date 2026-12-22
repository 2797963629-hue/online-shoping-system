import io
import unittest
from unittest.mock import Mock, patch

import split_control as ctl
from test_verify_split_release import run


class ProtocolTest(unittest.TestCase):
    def test_small_runs_cannot_skip_resource_verification(self):
        data = run(180)['monitor']
        for name in ('peaks', 'burstPeaks'):
            data[name]['activeStreams'] = 200
        ctl.resources(data, 180, 200)
        for key, name, value in (('linux', 'minAvailableMiB', 319),
                                 ('poolDelta', 'poolTimeouts', None),
                                 ('fullStreams', 'samples', 1)):
            with self.subTest(key=key), patch.dict(data[key], {name: value}), self.assertRaises(ValueError):
                ctl.resources(data, 180, 200)

    def test_service_must_check_database_identity(self):
        args = Mock(server_uuid='private-id', users=200, seconds=60, run='trial', app_host='10.1.2.3',
                    scenario='legacy')
        command = ctl.watch_command(args, 'service', ['--client-config', 'service.cnf'])
        self.assertIn('--server-uuid private-id', command)
        self.assertNotIn('--ssh-pid', command)
        self.assertIn('GOUGO_SPLIT_SETUP=1', ctl.watch_command(args, 'load', ['--client-config','load.cnf']))

    def test_service_must_be_ready_before_load(self):
        start = Mock()
        start.return_value.read.side_effect = ctl.Stop('service')
        with self.assertRaises(ctl.Stop):
            ctl.pair(start)
        self.assertEqual(start.call_count, 1)
        start.return_value.close.assert_called_once()

    def test_service_stops_before_next_load_heartbeat(self):
        a, b = Mock(), Mock()
        a.read.side_effect = ['ok', 'fault']
        b.read.side_effect = ['ok', 'ok']
        with self.assertRaises(ctl.Stop):
            ctl.pair(Mock(side_effect=[a, b]), delay=0)
        self.assertLessEqual(b.send.call_count, 1)
        for peer in a, b:
            peer.close.assert_called_once()

    def test_every_exit_status_matters(self):
        for result in ((0, 0), (1, 0), (0, 1)):
            a, b = Mock(), Mock()
            a.read.side_effect = ['ok', 'ok', 'done']
            b.read.side_effect = ['ok', 'done']
            a.wait.return_value, b.wait.return_value = result
            if any(result):
                with self.assertRaises(ctl.Stop):
                    ctl.pair(Mock(side_effect=[a, b]), delay=0)
            else:
                ctl.pair(Mock(side_effect=[a, b]), delay=0)
            self.assertEqual([c.args[0] for c in a.send.call_args_list], ['ok', 'finish'])
            b.send.assert_called_once_with('ok')
            a.close.assert_called_once()
            b.close.assert_called_once()

    def test_ssh_eof_and_partial_message_fail_closed(self):
        for raw in (b'', b'ok', b'other\n', b' ok\n', b'done \n'):
            process = Mock(stdout=io.BytesIO(raw))
            with patch.object(ctl.subprocess, 'Popen', return_value=process):
                peer = ctl.Channel(['ssh'])
                with self.assertRaises(ctl.Stop):
                    peer.read()
                peer.close()

    def test_both_audits_after_failure(self):
        for failure in (OSError(), ctl.Stop('driver')):
            audit = Mock(side_effect=[OSError(), True])
            result = ctl.exercise(Mock(side_effect=failure), audit)
            self.assertEqual(result, dict(driver=False, databaseService=False, databaseLoad=True))
            self.assertEqual([c.args[0] for c in audit.call_args_list], ['service', 'load'])

    def test_reject_unsafe_alias_path_and_public_endpoint(self):
        args = ['--service', 'alpha', '--load', 'beta', '--work-dir', '/opt/isolated',
                '--run', 'run-02', '--ssh-pid', '111', '--app-host', '10.1.2.3',
                '--server-uuid', 'c89fa520-9057-41a5-bc4b-16d24b93c70a',
                '--users', '10000', '--seconds', '180', '--isolated-test-db',
                '--commit', '5' * 40, '--output', 'test.json']
        self.assertEqual(ctl.parse(args).users, 10000)
        self.assertEqual(ctl.parse(args).scenario, 'legacy')
        for scenario in ('precise', 'full', 'hot'):
            with self.subTest(scenario=scenario):
                self.assertEqual(ctl.parse([*args, '--scenario', scenario]).scenario, scenario)
                invalid = [*args, '--scenario', scenario]
                invalid[args.index('--users')+1] = '200'
                with patch('sys.stderr', io.StringIO()), self.assertRaises(SystemExit):
                    ctl.parse(invalid)
        for seconds in ('60', '900', '1800'):
            invalid = [*args, '--scenario', 'hot']
            invalid[args.index('--seconds')+1] = seconds
            with patch('sys.stderr', io.StringIO()), self.assertRaises(SystemExit):
                ctl.parse(invalid)
        for key, value in (('--service', 'beta'), ('--load', '-A'), ('--work-dir', '/tmp/a;id'),
                           ('--work-dir', '/tmp/../root'), ('--run', '..'),
                           ('--app-host', '1.2.3.4'), ('--users', '4001')):
            copy = args.copy()
            copy[args.index(key)+1] = value
            with patch('sys.stderr', io.StringIO()), self.assertRaises(SystemExit):
                ctl.parse(copy)


if __name__ == '__main__':
    unittest.main()
