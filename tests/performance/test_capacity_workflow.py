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
        self.assertIn('["180","900"]', self.flow)
        self.assertIn('set -o pipefail', self.flow)
        self.assertIn('--customers --streams --storefront', self.flow)
        self.assertIn('ulimit -Sn 32768', self.flow)
        self.assertIn('GOUGO_LOAD_LIMIT:', self.flow)
        self.assertIn('GOUGO_LOAD_SOCKETS:', self.flow)
