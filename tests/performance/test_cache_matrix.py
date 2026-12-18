"""GG-029 离线回归，不打开 HTTP 或数据库连接。"""
from collections import Counter
from contextlib import contextmanager, redirect_stdout
from io import StringIO
import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import cache_matrix as matrix


def products():
    return [dict(productId=i + 1, productName='hidden 凡例', stockQty=8 if i % 5 else 0,
                 unitPrice=i % 13 + .5, categoryId=10 + 10 * (i % 3), shopId=1,
                 categoryName='测试', shopName='hidden', hasImage=True, editVersion=1)
            for i in range(1000)]


def metrics():
    return dict(mode='tiered', pageLimit=64, detailLimit=256, l1Hits=2, l1Misses=3,
                l1Evictions=1, l1Coalesced=0, l1Entries=3, l2Hits=1, l2Misses=2,
                l2Errors=0, dbLoads=2, invalidations=0, private='hidden')


class CacheMatrix(unittest.TestCase):
    def test_fallback_and_wrong_configuration_are_not_valid_experiments(self):
        wanted = ('tiered', 64, 256)
        self.assertTrue(matrix.valid_run(metrics(), wanted))
        for change in [dict(l2Errors=1), dict(l2Hits=0), dict(mode='local'), dict(l1Hits=0),
                       dict(pageLimit=256), dict(detailLimit=1024), dict(dbLoads=0)]:
            self.assertFalse(matrix.valid_run(metrics() | change, wanted))

    def test_default_or_implicit_port_rejected_before_any_connection(self):
        for http, config, isolated in [(8080, 'port=13007', True), (18091, 'port=3306', True),
                                       (18091, '', True), (18091, 'port=13007', False)]:
            with self.subTest(http=http, config=config), self.assertRaises(ValueError):
                matrix.ports(http, '[client]\n' + config, isolated)
        self.assertEqual(matrix.ports(18091, '[client]\nport=13007', True), 13007)

    def test_wrong_database_or_stale_http_aborts_before_login(self):
        wrong = products()
        wrong[-1]['stockQty'] = 9
        with patch.object(matrix, 'reference', return_value=(products(), [])), \
                patch.object(matrix, 'get', return_value=wrong), \
                patch.object(matrix, 'Session', side_effect=AssertionError('登录过早')):
            with self.assertRaises(ValueError):
                matrix.measure(None, None, 'hidden')

    def test_workload_repeats_medium_set_and_validates_page_order_and_filters(self):
        expected, sweep = matrix.workload('hidden', products(), [])
        counts = Counter(sweep)
        pages = [p for p in counts if p.startswith('/products/page?')]
        details = [p for p in counts if p.split('/')[-1].isdigit()]
        self.assertGreaterEqual(len(pages), 128)
        self.assertGreater(len(details), 512)
        self.assertGreater(max(counts[p] for p in pages), 50)
        self.assertGreater(max(counts[p] for p in details), 50)
        self.assertIn('/products/categories', counts)
        self.assertEqual(set(expected), set(counts))
        self.assertEqual([i['productId'] for i in expected[pages[0]]['items'][:5]], [2, 3, 4, 5, 7])
        filtered = next(p for p in pages if 'categoryId=20' in p and 'inStock=1' in p)
        self.assertEqual(expected[filtered]['total'], 267)
        self.assertTrue(all(i['categoryId'] == 20 and i['stockQty'] > 0 for i in expected[filtered]['items']))

    def test_snapshot_whitelists_counters_and_keeps_end_gauge(self):
        before = metrics()
        after = before | dict(l1Hits=25, l1Entries=1, l2Hits=12)
        result = matrix.delta(before, after)
        self.assertEqual((result['l1Hits'], result['l2Hits'], result['l1Entries']), (23, 11, 1))
        self.assertNotIn('private', result)
        for bad in [dict(l1Hits=True), dict(l2Hits=0), dict(mode='off'), dict(pageLimit=32)]:
            with self.assertRaises(ValueError):
                matrix.delta(before, after | bad)

    def test_correctness_counts_all_errors_and_percentiles_include_them(self):
        samples = [(i, 'ok') for i in range(1, 99)] + [(99, 'wrong'), (100, 'error')]
        result = matrix.summary(samples)
        self.assertEqual(result['correct_pct'], 98)
        self.assertEqual((result['p50_ms'], result['p95_ms'], result['p99_ms']), (50, 95, 99))
        self.assertFalse(result['passed'])
        self.assertEqual(result['wrong'], 1)
        self.assertEqual(result['error'], 1)

    def test_fixture_and_errors_are_redacted_even_on_failure(self):
        @contextmanager
        def fixture(*args):
            print('hidden')
            try:
                yield 'hidden'
            finally:
                print('hidden')

        output = StringIO()
        with patch.object(matrix.Path, 'read_text', return_value='[client]\nport=13007'), \
                patch.object(matrix, 'sql', return_value='13007'), \
                patch.object(matrix.catalog_probe, 'fixture', fixture), \
                patch.object(matrix, 'measure', side_effect=RuntimeError('hidden')), redirect_stdout(output):
            code = matrix.main(['--port', '18091', '--client-config', __file__,
                                '--mysql', 'mysql', '--isolated-test-db'])
        self.assertNotIn('hidden', output.getvalue())
        self.assertFalse(json.loads(output.getvalue())['passed'])
        self.assertNotEqual(code, 0)

    def test_six_sweeps_include_failures_and_keep_hot_reads_separate(self):
        expected = {'/products/page?page=1': {'total': 1000}, '/products/1': {'stockQty': 1},
                    '/products/2': {'stockQty': 8}, '/products/categories': []}
        sweep = list(expected) + ['/products/1', '/products/page?page=1']

        def public(conn, path):
            if path == '/products/2':
                return {'stockQty': 7}
            if path == '/products/categories':
                raise TimeoutError
            return expected[path]

        admin = Mock()
        admin.check.side_effect = [metrics() | dict(l1Hits=i) for i in (10, 15, 23, 29)]
        with patch.object(matrix, 'get', public), patch.object(matrix, 'sleep') as wait, \
                patch.object(matrix.catalog_probe, 'db_cost', side_effect=[(10, 5, 0), (12, 45, 0)]):
            result = matrix.benchmark(SimpleNamespace(port=18091), expected, sweep, admin)
        self.assertEqual([w.args for w in wait.call_args_list], [(2.1,), (2.1,)])
        self.assertEqual((result['db_queries'], result['rows_examined']), (2, 40))
        self.assertEqual((result['n'], result['wrong'], result['error']), (36, 6, 6))
        self.assertFalse(result['passed'])
        self.assertEqual(result['cache']['l1Hits'], 19)
        self.assertEqual([r['cache']['l1Hits'] for r in result['rounds']], [5, 8, 6])
        self.assertEqual(result['groups']['hot']['n'], 24)
        self.assertEqual(result['groups']['medium']['wrong'], 6)
        self.assertEqual(result['groups']['categories']['error'], 6)
        self.assertNotIn('hidden', json.dumps(result))


if __name__ == '__main__':
    unittest.main()
