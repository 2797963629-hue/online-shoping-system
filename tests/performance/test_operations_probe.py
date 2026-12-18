"""Offline checks for the isolated incident probe."""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import operations_probe as op
from operations_probe import FIELDS, Outage, check_ledger, snapshot, target


class ProbeTest(unittest.TestCase):
    def test_only_non_default_ports_and_explicit_isolation(self):
        for port, isolated in [(8080, True), (80, True), (18128, False)]:
            with self.assertRaises(ValueError):
                target(port, isolated)
        self.assertEqual(target(18128, True), 'http://127.0.0.1:18128')

    def test_samples_reject_partial_records_and_never_log_arbitrary_fields(self):
        data = dict.fromkeys(FIELDS, 0)
        data.update(poolActive=None, poolMax=None, poolPending=None, secret='hidden')
        self.assertNotIn('secret', snapshot(data))
        for field, invalid in [('poolMax', 1), ('errors60s', True), ('oldestOverdueSeconds', -1),
                               ('poolActive', 'x'), ('activeStreams', None)]:
            with self.assertRaises(ValueError):
                snapshot({**data, field: invalid})
        del data['requests60s']
        with self.assertRaises(ValueError):
            snapshot(data)

    def test_recovery_needs_prior_success_interruption_and_new_success(self):
        state = Outage()
        for at, ok in [(0, False), (200, True), (500, True), (900, False), (1500, False)]:
            self.assertIsNone(state.observe(at, ok))
        self.assertEqual(state.observe(4300, True),
                         dict(last_ok_ms=500, first_down_ms=900, recovered_ms=4300, observed_outage_ms=3400))

    def test_each_order_needs_one_reservation_release_expiry_and_no_payment(self):
        good = [(41, 1, 1, 1, 0), (42, 1, 1, 1, 0)]
        check_ledger(good, [41, 42], 2)
        for rows, stock in [(good, 1), (good[:1], 2), ([good[0], good[0]], 2)]:
            with self.assertRaises(AssertionError):
                check_ledger(rows, [41, 42], stock)
        for i in range(1, 5):
            bad = list(good[0])
            bad[i] += 1
            with self.assertRaises(AssertionError):
                check_ledger([bad, good[1]], [41, 42], 2)

    def test_restart_requires_identical_paid_order_stock_and_ledger(self):
        receipt = (7, 12, 45, 61)
        sql_row = '7\t12\t45\t61\tPAID\tTO_SHIP\t1\t1.00\t1.00\t0\t1\t0'
        with patch.object(op, 'sql', return_value=sql_row):
            self.assertTrue(op.sale_intact(None, receipt))
        for damaged in ['', sql_row + '\n' + sql_row, sql_row.replace('61', '62'),
                        sql_row.replace('1.00', '9.00'), sql_row.replace('PAID', 'UNPAID'),
                        sql_row[:-5] + '1\t1\t0', sql_row[:-3] + '2\t0', sql_row[:-1] + '1']:
            with patch.object(op, 'sql', return_value=damaged):
                self.assertFalse(op.sale_intact(None, receipt))

    def test_a_temporary_read_failure_and_expired_session_do_not_prove_a_restart(self):
        first = dict(sampledAt=100000, uptimeSeconds=45)
        same = dict(sampledAt=109800, uptimeSeconds=54)
        fresh = dict(sampledAt=109800, uptimeSeconds=5)
        self.assertFalse(op.new_process(first, same))
        self.assertTrue(op.new_process(first, fresh))

    def test_mismatched_application_is_rejected_before_login_or_writes(self):
        args = SimpleNamespace(port=18128, mode='lock', mysql='mysql')
        with patch.object(op, 'read_marker', return_value=None), patch.object(op, 'Session') as login, \
                patch.object(op, 'prepare') as prepare:
            with self.assertRaises(AssertionError):
                op.checked_run(args, 'http://127.0.0.1:18128', 'sample')
            login.assert_not_called()
            prepare.assert_not_called()


if __name__ == '__main__':
    unittest.main()
