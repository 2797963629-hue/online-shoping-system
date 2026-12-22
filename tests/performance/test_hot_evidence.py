"""GG-051 双机单品场，使用合成统计，不访问 HTTP 或数据库。"""
from copy import deepcopy
import json
import unittest

from hot_evidence import assess


def sample():
    before = dict(orders=1000, reserves=1000, remaining=0, payments=0, paid_amount=0,
                  unique=True, orders_match=True, ledger_match=True, inventory_match=True, passed=True)
    return dict(phase='complete', passed=True, private_preflight=True,
                users=10000, stock=1000, prepared_buyers=10000, keep_alive_profiles=11025,
                prepare_ms=1850000.5, sent=10000, preconnected=10000, launched=10000,
                peak_in_flight=9423, row_lock_waits=1121, row_lock_ms=9729,
                send_p50_ms=100, send_p95_ms=199, send_p99_ms=230, send_span_ms=250, launch_span_ms=239,
                p95_ms=7400, p99_ms=8050, end_to_end_p95_ms=7550, end_to_end_p99_ms=8230,
                counts=dict(success=1000, sold_out=9000, conflict=0, timeout=0, error=0),
                payment_counts=dict(success=1000, timeout=0, error=0), reserved=before,
                final=dict(before, payments=1000, paid_amount=2500.0))


class HotEvidence(unittest.TestCase):
    def test_returns_only_known_typed_aggregates_without_imposing_mixed_load_latency(self):
        row = sample()
        row['ssh_pid'] = 1234
        row['private'] = {'cookie': 'sensitive'}
        row['final']['requestId'] = 'sensitive'
        self.assertEqual(assess(row), sample())
        # 返回的结构不能引用原始嵌套记录。
        result = assess(row)
        row['final']['paid_amount'] = 'sensitive'
        self.assertEqual(result['final']['paid_amount'], 2500)

    def test_any_missing_measurement_rejects_an_otherwise_passing_run(self):
        row = sample()
        for key, value in row.items():
            with self.subTest(key=key):
                self.assertIs(assess({k: v for k, v in row.items() if k != key})['passed'], False)
            if isinstance(value, dict):
                for field in value:
                    with self.subTest(key=key, field=field):
                        changed = deepcopy(row)
                        changed[key].pop(field)
                        self.assertIs(assess(changed)['passed'], False)

    def test_synthetic_success_does_not_hide_invalid_balance_counts_or_timings(self):
        for key, bad in [('phase', 'orders'), ('phase', ['sensitive']), ('passed', 1),
                         ('private_preflight', False), ('stock', 999), ('users', 9999),
                         ('prepared_buyers', 9999), ('prepare_ms', 3600001), ('keep_alive_profiles', 0),
                         ('preconnected', 9999), ('launched', 9999), ('sent', 9999), ('peak_in_flight', 10001),
                         ('peak_in_flight', 0), ('row_lock_ms', -1), ('row_lock_waits', True),
                         ('send_p50_ms', 201), ('send_p99_ms', 251), ('launch_span_ms', float('nan')),
                         ('p95_ms', float('inf')), ('end_to_end_p95_ms', 7399), ('end_to_end_p99_ms', 7900),
                         ('error', 'sensitive'), ('counts.success', 1001), ('counts.sold_out', 8999),
                         ('counts.conflict', 1), ('counts.error', False), ('counts.timeout', 1),
                         ('counts.unclassified', 1), ('reserved.ledger_match', False),
                         ('reserved.orders_match', 1), ('reserved.paid_amount', 2.5), ('reserved.payments', 1),
                         ('payment_counts.success', 999), ('payment_counts.timeout', 1), ('payment_counts.error', 1),
                         ('final.reserves', 999), ('final.orders', 1001), ('final.unique', False),
                         ('final.inventory_match', False), ('final.payments', 999), ('final.remaining', 1),
                         ('final.paid_amount', 2500.01), ('final.passed', False)]:
            with self.subTest(key=key, bad=bad):
                row = sample()
                parent, _, leaf = key.rpartition('.')
                (row[parent] if parent else row)[leaf] = bad
                result = assess(row)
                self.assertIs(result['passed'], False)
                self.assertNotIn('sensitive', json.dumps(result, allow_nan=False))

    def test_malformed_or_interrupted_run_is_safe_and_preserves_observed_failures(self):
        for row in (None, [], {}, 'sensitive', dict(phase='sensitive'), dict(final=['sensitive']),
                    dict(counts='sensitive'), dict(prepare_ms=10 ** 1000)):
            result = assess(row)
            self.assertIs(result['passed'], False)
            self.assertNotIn('sensitive', json.dumps(result, allow_nan=False))
        counts = dict(success=999, sold_out=8999, conflict=0, timeout=1, error=1)
        row = dict(phase='reserved', passed=False, sent=9999, counts=counts, error='sensitive',
                   reserved=dict(orders=1000, orders_match=False, userId='sensitive'))
        result = assess(row)
        self.assertIs(result['passed'], False)
        self.assertEqual(result['counts'], counts)
        self.assertEqual(result['sent'], 9999)
        self.assertEqual(result['reserved'], dict(orders=1000, orders_match=False))
        self.assertNotIn('sensitive', json.dumps(result))

    def test_only_standard_error_categories_and_preflight_stages_can_be_public(self):
        failed = dict(phase='preflight', passed=False, error='PreflightError', preflight_stage='catalog')
        self.assertEqual(assess(failed), failed)
        for stage in ('sensitive', ['sensitive'], 'config'):
            result = assess(dict(sample(), preflight_stage=stage))
            self.assertIs(result['passed'], False)
            self.assertNotIn('sensitive', json.dumps(result))
        self.assertEqual(assess(dict(passed=False, error='TimeoutError'))['error'], 'TimeoutError')


if __name__ == '__main__':
    unittest.main()
