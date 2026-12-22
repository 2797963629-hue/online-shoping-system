"""Synthetic SSH replies for the four scenarios. No hosts or database involved."""
from contextlib import nullcontext, redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
from subprocess import CompletedProcess
import unittest
from unittest.mock import Mock, patch

import split_control as ctl
from strict_evidence import assess
from test_hot_evidence import sample as burst
from test_precise_evidence import precise_sample
from test_strict_evidence import lines
from test_verify_split_release import run


ARGS = ['--service', 'service', '--load', 'load', '--work-dir', '/opt/isolated',
        '--run', 'run-04', '--ssh-pid', '111', '--app-host', '10.1.2.3',
        '--server-uuid', 'c89fa520-9057-41a5-bc4b-16d24b93c70a',
        '--users', '10000', '--seconds', '180', '--isolated-test-db',
        '--commit', '5' * 40, '--output', 'offline.json']


def scenario_data(scenario):
    data = run(180)
    if scenario == 'precise':
        rows = precise_sample()
        rows[-4].update(workers=2, sockets=384, limit=4096)
        data['evidence'] = assess(lines(rows).splitlines(), 10000, 180, 4096, 2, 384, True, True)
    elif scenario == 'full':
        data['evidence']['isolated'] = True
    elif scenario == 'hot':
        data['evidence'] = burst()
        data['evidence']['cookie'] = 'private-secret'
        data['monitor'].update(samples=622, durationMs=1862000, readyAtMs=None,
                               burstSamples=0, burstPeaks={}, fullStreams={}, burstStreams={})
        data['monitor']['peaks']['activeStreams'] = 0
        for role in ('service', 'load'):
            data[role]['samples'] = 1862
    return data


class Scenarios(unittest.TestCase):
    def simulate(self, scenario, expected, *, data=None, fail=None):
        data = scenario_data(scenario) if data is None else data
        args = ARGS if scenario == 'legacy' else [*ARGS, '--scenario', scenario]
        calls = []

        def remote(command, **kwargs):
            role, text = command[-2:]
            self.assertIn('StrictHostKeyChecking=yes', command)
            calls.append((role, text))
            result, code = {}, 0
            if 'split_preflight.py' in text:
                result = dict(ok=fail != 'preflight')
            elif 'verify_database.py' in text:
                code = int(fail == role)
            elif '/guard.json' in text:
                result = data[role]
            elif '/monitor.json' in text:
                result = data['monitor']
            elif '/private.jsonl' in text:
                result, code = data['evidence'], int(fail == 'strict')
            else:
                self.assertIn('SHA256SUMS', text)
            return CompletedProcess(command, code, stdout=json.dumps(result).encode())

        def channel(command):
            role, text = command[-2:]
            calls.append((role, text))
            protocol = ['ok', 'ok', 'done'] if role == 'service' else ['ok', 'done']
            peer = Mock()
            peer.read.side_effect = protocol
            peer.wait.return_value = int(role == 'load' and fail == 'driver')
            return peer

        output, logs = StringIO(), StringIO()
        with patch.object(ctl.subprocess, 'run', side_effect=remote), \
                patch.object(ctl, 'Channel', side_effect=channel), patch.object(ctl, 'sleep'), \
                patch.object(Path, 'open', return_value=nullcontext(output)), \
                redirect_stdout(logs), redirect_stderr(logs):
            status = ctl.main(args)
        report = json.loads(output.getvalue())
        self.assertNotIn('private-secret', output.getvalue() + logs.getvalue())
        self.assertEqual(status, 0 if expected else 1, logs.getvalue())
        self.assertIs(report['passed'], expected)
        self.assertEqual(report.get('scenario', 'legacy'), scenario)
        if fail != 'preflight':
            self.assertEqual([role for role, text in calls if 'verify_database.py' in text],
                             ['service', 'load'])
        return report, calls

    def test_mixed_runs_use_the_requested_gate_and_verify_both_hosts(self):
        for scenario in ('legacy', 'precise', 'full'):
            with self.subTest(scenario=scenario):
                report, calls = self.simulate(scenario, True)
                self.assertEqual(report['seconds'], 180)
                watches = [(r, cmd) for r, cmd in calls if 'split_watch.py' in cmd]
                self.assertEqual([r for r, _ in watches], ['service', 'load'])
                for _, cmd in watches:
                    self.assertIn('--scenario ' + scenario, cmd)
                self.assertIn('GOUGO_SPLIT_SETUP=1', watches[1][1])
                proof, = [cmd for _, cmd in calls if 'strict_evidence.py' in cmd]
                self.assertIn('--warm-reads', proof)
                self.assertEqual('--isolate' in proof, scenario != 'legacy')
                self.assertEqual('--precise' in proof, scenario == 'precise')
                self.assertEqual('precise' in report['evidence'], scenario == 'precise')

    def test_hot_is_one_burst_with_only_sanitized_evidence_and_no_duration(self):
        report, calls = self.simulate('hot', True)
        self.assertNotIn('seconds', report)
        self.assertEqual(report['evidence'], burst())
        self.assertTrue(report['strict'])
        self.assertFalse(any('strict_evidence.py' in cmd or 'GOUGO_WARM_READS' in cmd for _, cmd in calls))

    def test_no_scenario_can_skip_preflight_exit_codes_both_audits_or_guards(self):
        for scenario in ('precise', 'full', 'hot'):
            for failure in ('preflight', 'driver', 'service', 'load', 'strict'):
                with self.subTest(scenario=scenario, failure=failure):
                    _, calls = self.simulate(scenario, False, fail=failure)
                    if failure == 'preflight':
                        self.assertFalse(any('split_watch.py' in cmd for _, cmd in calls))
            for role in ('service', 'load'):
                with self.subTest(scenario=scenario, role=role):
                    data = scenario_data(scenario)
                    data[role]['minAvailableMiB'] = 319
                    self.simulate(scenario, False, data=data)

    def test_precise_uses_full_transaction_check_even_after_remote_pass(self):
        data = scenario_data('precise')
        data['evidence']['reconciliation']['actual'][1] -= 1
        self.simulate('precise', False, data=data)

    def test_hot_rejects_bad_transactions_and_incomplete_monitoring(self):
        for key, value in (('samples', 1), ('failedSamples', 1), ('samples', True),
                           ('linux.minAvailableMiB', 319), ('poolDelta.poolTimeouts', 1)):
            with self.subTest(key=key):
                data = scenario_data('hot')
                parent, _, field = key.rpartition('.')
                monitor = data['monitor']
                (monitor[parent] if parent else monitor)[field] = value
                self.simulate('hot', False, data=data)
        data = scenario_data('hot')
        data['evidence']['final']['payments'] = 999
        report, _ = self.simulate('hot', False, data=data)
        self.assertFalse(report['strict'])

    def test_hot_monitor_and_both_guards_cover_the_observed_preparation(self):
        # The driver measured 1,850,000.5 ms, which needs >= 1,665 guard samples.
        data = scenario_data('hot')
        data['monitor']['durationMs'] = 1850000
        self.simulate('hot', False, data=data)
        data['monitor']['durationMs'] = 1850001
        for role in ('service', 'load'):
            with self.subTest(role=role):
                data[role]['samples'] = 1664
                self.simulate('hot', False, data=data)
                data[role]['samples'] = 1665
        self.simulate('hot', True, data=data)

    def test_private_guard_details_and_sampler_extras_stay_out_of_the_report(self):
        data = scenario_data('hot')
        data['service']['tunnel'] = 'private-secret'
        data['monitor']['peaks']['raw'] = 'private-secret'
        self.simulate('hot', True, data=data)
        data['load']['reason'] = 'private-secret'
        self.simulate('hot', False, data=data)

    def test_controller_rechecks_notification_totals_and_the_final_catalog(self):
        for field, bad in (('restockRecipients', 9999), ('finalStockReaders', 238),
                           ('skipped', 0), ('received', 79999), ('fallbacks', 1914)):
            with self.subTest(field=field):
                data = scenario_data('precise')
                data['evidence']['precise'][field] = bad
                self.simulate('precise', False, data=data)
        data = scenario_data('precise')
        data['evidence']['reconciliation']['finalCatalog'] = 1
        self.simulate('precise', False, data=data)

    def test_wrong_gate_or_corrupt_summary_never_passes_with_a_zero_exit(self):
        for scenario, source in (('precise', 'full'), ('full', 'precise')):
            with self.subTest(scenario=scenario):
                self.simulate(scenario, False, data=scenario_data(source))
        for scenario in ('full', 'precise'):
            data = scenario_data(scenario)
            data['evidence']['minutes'][-1]['followup'] -= 1
            self.simulate(scenario, False, data=data)
            data = scenario_data(scenario)
            data['evidence'].pop('isolated', None)
            self.simulate(scenario, False, data=data)

    def test_new_mixed_scenarios_only_accept_driver_supported_durations(self):
        for scenario in ('precise', 'full'):
            args = [*ARGS, '--scenario', scenario]
            args[args.index('--seconds')+1] = '60'
            with self.subTest(scenario=scenario), redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                ctl.parse(args)


if __name__ == '__main__':
    unittest.main()
