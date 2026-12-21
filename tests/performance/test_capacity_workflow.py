"""Capacity failure must not suppress the independent database check."""
from pathlib import Path
import unittest


class WorkflowCheck(unittest.TestCase):
    def setUp(self):
        self.flow = (Path(__file__).resolve().parents[2] /
                     '.github/workflows/capacity.yml').read_text('utf8')

    def test_reconcile_failed_load_after_successful_start(self):
        audit = self.flow.split('- name: Reconcile the entire disposable database')[1].split('- name:')[0]
        self.assertIn("if: always() && steps.stack.outcome == 'success'", audit)
        self.assertIn('tests/verify_database.py', audit)
        self.assertNotIn('continue-on-error', self.flow)
        self.assertIn('docker compose down -v', self.flow)

    def test_keep_both_windows_and_no_retry(self):
        self.assertIn('["180","900",', self.flow)
        self.assertIn('set -o pipefail', self.flow)
        self.assertIn('--customers --streams --storefront', self.flow)
        self.assertIn('ulimit -Sn 32768', self.flow)
        self.assertIn('GOUGO_LOAD_LIMIT:', self.flow)
        self.assertIn('GOUGO_LOAD_SOCKETS:', self.flow)

    def test_driver_identity_and_strict_minutes(self):
        gate = self.flow.split('- name: Verify the measured minutes')[-1].split('- name:')[0]
        self.assertIn("if: always() && steps.stack.outcome == 'success'", gate)
        self.assertIn('tests/performance/strict_evidence.py', gate)
        for arg in ('workers', 'sockets', 'limit'):
            key = 'GOUGO_LOAD_' + arg.upper()
            self.assertIn(key + ':', self.flow.split('    steps:')[0])
            self.assertIn(f'--{arg} "${key}"', gate)
        self.assertIn('exit "$rc"', gate)
        self.assertIn('evidence.json', gate)
        self.assertNotIn('cat "$RUNNER_TEMP/results.jsonl"', self.flow)

    def test_collect_resource_metrics_even_on_failure(self):
        job = self.flow.split('- name: Exercise authenticated')[1].split('- name:')[0]
        self.assertIn('tests/performance/capacity_monitor.py', job)
        self.assertIn('trap stop_monitor EXIT', job)
        self.assertIn('wait "$monitor_pid"', job)
        check = self.flow.split('- name: Check isolated resource samples')[-1].split('- name:')[0]
        self.assertIn("if: always() && steps.stack.outcome == 'success'", check)
        self.assertIn('gougo-monitor-', check)
        self.assertIn("['poolTimeouts']", check)
        self.assertIn("['activeStreams']", check)

    def test_continuous_half_hour(self):
        self.assertIn('["180","900","1800"]', self.flow)
        self.assertIn('options: ["180", "900", "1800"]', self.flow)
        self.assertIn('timeout-minutes: 65', self.flow)
        self.assertIn('fail-fast: false', self.flow)
        self.assertEqual(self.flow.count('tests/performance/capacity.py --port'), 1)

    def test_record_preparation_and_inflight_budget(self):
        self.assertIn('GOUGO_WARM_READS: "1"', self.flow)
        self.assertIn('GOUGO_LOAD_LIMIT: "4096"', self.flow)
        self.assertIn('--warm-reads', self.flow.split('strict_evidence.py')[1])
        self.assertIn('::notice title=Runner data::gougo-runner-', self.flow)

    def test_publish_only_allowlisted_handshake_failures(self):
        self.assertIn("proof.get('handshake')", self.flow)
        self.assertIn("::notice title=Handshake issue::", self.flow)

    def test_bound_the_ci_pool_and_preserve_stack_diagnostics(self):
        self.assertIn('SHOP_CATALOG_REDIS_TTL_SECONDS: "45"', self.flow)
        self.assertIn('SERVER_TOMCAT_THREADS_MAX: "40"', self.flow)
        self.assertIn('SPRING_DATASOURCE_HIKARI_MAXIMUM_POOL_SIZE: "20"', self.flow)
        self.assertIn("tests/performance/stream_startup.py --stack", self.flow)
        self.assertIn("for message in public_messages(raw):", self.flow)
