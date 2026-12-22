"""GG-022 离线回归。所有 HTTP 和数据库边界都用合成结果代替。"""
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from io import StringIO
import json
import os
from copy import deepcopy
from pathlib import Path
from subprocess import CompletedProcess
from threading import Barrier, Event
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import catalog_probe
import hot_product as hot
import split_preflight as probe
from test_split_preflight import CONFIG, DB_SOCKET, HOST, PEER, UUID
from test_hot_evidence import sample


@contextmanager
def marker(args, size):
    print('sensitive')
    try:
        yield 'sensitive'
    finally:
        print('cleaned')


class Results(unittest.TestCase):
    def test_only_exact_stock_conflict_is_a_shortage(self):
        detail = {'detail': '样品 库存不足，请调整数量。'}
        for status, body, outcome in [
            (409, detail, 'sold_out'),
            (409, {'detail': '库存不足'}, 'conflict'),
            (409, {'detail': '别的商品 库存不足，请调整数量。'}, 'conflict'),
            (409, {'detail': '商品库存已变化，请重新确认。'}, 'conflict'),
            (409, {}, 'conflict'), (500, detail, 'error'),
            (408, {}, 'timeout'), (504, {}, 'timeout'), (403, {}, 'error')
        ]:
            with self.subTest(status=status, body=body):
                self.assertEqual(hot.classify(status, body, 13, '样品'), outcome)

    def test_invalid_receipts_cannot_be_paid(self):
        valid = dict(orderId=51, groupId=31, productId=13, salePrice=2.5,
                     quantity=1, orderAmount=2.5, payStatus='UNPAID')
        self.assertEqual(hot.classify(200, valid, 13, '样品'), 'success')
        for bad in (dict(orderId=0), dict(groupId=None), dict(quantity=2), dict(productId=14),
                    dict(orderAmount=2.49), dict(salePrice=2.51), dict(payStatus='PAID')):
            with self.subTest(bad=bad):
                self.assertEqual(hot.classify(200, valid | bad, 13, '样品'), 'error')

    def test_send_offsets_and_latency_are_independent_in_milliseconds(self):
        samples = [hot.Sample('sold_out', 7 + i / 1000, 2 * (i + 1)) for i in reversed(range(100))]
        report = hot.summary(samples)
        self.assertEqual(report['sent'], 100)
        self.assertEqual(report['send_span_ms'], 99)
        self.assertEqual(report.get('send_p50_ms'), 49)
        self.assertEqual(report['send_p95_ms'], 94)
        self.assertEqual(report.get('send_p99_ms'), 98)
        self.assertEqual(report['p95_ms'], 190)
        self.assertEqual(report['p99_ms'], 198)
        self.assertEqual(report['counts'], dict(success=0, sold_out=100, conflict=0, timeout=0, error=0))


class Reconciliation(unittest.TestCase):
    def setUp(self):
        self.sales = [hot.Sale(7, 'a', 51, 31), hot.Sale(8, 'b', 52, 32)]
        self.rows = dict(product=[[16, 0, 2.5]], ledger=[
            [16, 'MANUAL', 0, 2, 2, None, 6],
            [16, 'RESERVE', 2, -1, 1, 52, 8],
            [16, 'RESERVE', 1, -1, 0, 51, 7],
        ], orders=[
            [8, 'b', 52, 32, 8, 'b', 'DIRECT', 'PAID', 'TO_SHIP', 16, 13, 1, 2.5, 2.5],
            [7, 'a', 51, 31, 7, 'a', 'DIRECT', 'PAID', 'TO_SHIP', 16, 13, 1, 2.5, 2.5],
        ])

    def check(self, paid=True):
        return hot.reconcile(13, 2, self.sales, self.rows, paid=paid)

    def test_payment_requires_exact_unpaid_and_paid_transitions(self):
        self.assertTrue(self.check()['passed'])
        self.assertEqual(self.check()['paid_amount'], 5)
        self.assertFalse(self.check(paid=False)['passed'])
        for order in self.rows['orders']:
            order[7:9] = ['UNPAID', 'UNPAID']
            order[-1] = None
        self.assertTrue(self.check(paid=False)['passed'])
        self.assertFalse(self.check()['passed'])

    def test_compensating_amounts_or_swapped_buyers_and_tokens_fail(self):
        a, b = self.rows['orders']
        for index, first, second in [(0, 7, 8), (1, 'a', 'b'), (2, 51, 52), (3, 31, 32),
                                     (4, 7, 8), (5, 'a', 'b'), (9, 15, 17), (10, 14, 12),
                                     (11, 2, 0), (12, 2, 3), (13, 2, 3)]:
            with self.subTest(index=index):
                orig = a[index], b[index]
                a[index], b[index] = first, second
                self.assertFalse(self.check()['passed'])
                a[index], b[index] = orig

    def test_duplicate_sale_or_oversell_fails(self):
        self.rows['orders'].append(self.rows['orders'][0])
        self.assertFalse(self.check()['passed'])
        self.sales.append(self.sales[1])
        self.assertFalse(self.check()['passed'])
        self.rows['product'][0][1] = -1
        self.assertFalse(self.check()['passed'])

    def test_inventory_chain_cannot_skip_repeat_or_reserve_for_another_buyer(self):
        ledger = self.rows['ledger']
        for index, value in [(0, 17), (1, 'RELEASE'), (2, 9), (3, 1), (4, -1), (5, 51), (6, 7)]:
            with self.subTest(index=index):
                original = ledger[1][index]
                ledger[1][index] = value
                self.assertFalse(self.check()['passed'])
                ledger[1][index] = original
        ledger.pop()
        self.assertFalse(self.check()['passed'])


class Isolation(unittest.TestCase):
    def run_cli(self, *argv):
        out, errors = StringIO(), StringIO()
        with redirect_stdout(out), redirect_stderr(errors):
            code = hot.main(['--mysql', 'mysql', '--client-config', str(Path(__file__)),
                             '--users', '20', '--stock', '3', *argv])
        self.assertNotEqual(code, 0)
        self.assertEqual(errors.getvalue(), '')
        self.assertNotIn('sensitive', out.getvalue())
        self.assertFalse(json.loads(out.getvalue())['passed'])
        return json.loads(out.getvalue())['phase']

    def test_invalid_inputs_do_not_reach_preparation(self):
        for argv in [('--port', '18121'), ('--port', '8080', '--isolated-test-db'),
                     ('--port', '18121', '--isolated-test-db', '--stock', '0'),
                     ('--port', '18121', '--isolated-test-db', '--users', '0'),
                     ('--port', 'sensitive')]:
            with self.subTest(argv=argv), patch.object(hot, 'sql', side_effect=RuntimeError('sensitive')):
                self.assertEqual(self.run_cli(*argv), 'arguments')

    def test_default_db_is_refused(self):
        with patch.object(hot, 'sql', return_value='3306'), patch.object(hot, 'register', side_effect=AssertionError):
            self.assertEqual(self.run_cli('--port', '18121', '--isolated-test-db'), 'database')

    def test_preconnect_must_check_db_identity_before_any_fixture(self):
        with patch.object(hot, 'sql', return_value='3308'), patch.object(hot, 'verify_instance') as app, \
                patch.object(hot.shutil, 'which', return_value='node'):
            self.assertEqual(self.run_cli('--port', '18121', '--isolated-test-db', '--preconnect',
                                          '--users', '300', '--stock', '30'), 'database')
            app.assert_not_called()

    def test_preconnect_rejects_mysql_client_resolving_to_a_different_port(self):
        with patch.object(hot, 'sql', return_value='13414'), patch.object(hot, 'verify_instance') as app, \
                patch.object(hot.restore_probe, 'client', return_value=(13413, 'sensitive')), \
                patch.object(hot.restore_probe.Instance, 'identify'), patch.object(hot.shutil, 'which', return_value='node'):
            app.side_effect = ValueError
            self.assertEqual(self.run_cli('--port', '18213', '--isolated-test-db', '--preconnect',
                                          '--users', '300', '--stock', '30'), 'database')
            app.assert_not_called()

    def test_mismatched_app_receives_only_the_read_before_registration(self):
        matched = dict(productName='sensitive 收纳盒 0000', stockQty=0, productId=30)
        for status, items in [(200, []), (200, [matched, matched]), (403, [matched]),
                              (200, [matched | dict(productName='另一批')]),
                              (200, [matched | dict(stockQty=1)])]:
            with self.subTest(items=items, status=status), patch.object(hot, 'sql', return_value='3308'), \
                    patch.object(catalog_probe, 'fixture', marker), \
                    patch.object(hot, 'request', return_value=(status, items, '')) as app:
                self.assertEqual(self.run_cli('--port', '18121', '--isolated-test-db'), 'identity')
                self.assertEqual([call.args[:3] for call in app.call_args_list],
                                 [(18121, 'GET', '/products?keyword=sensitive')])

    def test_help_is_machine_readable(self):
        out = StringIO()
        with redirect_stdout(out), self.assertRaises(SystemExit) as status:
            hot.main(['--help'])
        self.assertEqual(status.exception.code, 0)
        self.assertTrue(out.getvalue().startswith('{'))
        self.assertIn('--users', json.loads(out.getvalue())['help'])


class SplitIsolation(unittest.TestCase):
    base = ['--port', '18211', '--isolated-test-db', '--mysql', 'mysql', '--client-config', 'fake.cnf',
            '--users', '10000', '--stock', '1000', '--preconnect']
    private = ['--app-host', HOST, '--server-uuid', UUID, '--ssh-pid', '70']

    def test_cli_exports_a_single_sanitized_sample_and_rechecks_counts(self):
        for lost in (0, 1):
            def finish(args, first, report):
                report.update(sample(), private='sensitive')
                report['counts'].update(timeout=lost, sold_out=9000-lost)

            out = StringIO()
            with patch.object(Path, 'is_file', return_value=True), patch.object(hot.shutil, 'which', return_value='node'), \
                    patch.object(probe, 'preflight', return_value=SimpleNamespace(port=13411)), \
                    patch.object(hot, 'verify_instance'), patch.object(hot, 'locks', return_value=(1, 2)), \
                    patch.object(hot, 'register', return_value=hot.Buyer(1, 'buyer', 'id=1', 'token1')), \
                    patch.object(hot, 'sql', side_effect=['13411', 'buyer']), patch.object(hot, 'run', finish), \
                    redirect_stdout(out), redirect_stderr(out):
                code = hot.main(self.base + self.private)
            self.assertEqual(code, lost)
            self.assertEqual(len(out.getvalue().splitlines()), 1)
            self.assertNotIn('sensitive', out.getvalue())
            self.assertEqual(json.loads(out.getvalue())['counts']['timeout'], lost)
            self.assertIs(json.loads(out.getvalue())['passed'], not lost)

    def test_partial_private_flags_or_wrong_tier_cannot_fall_back_to_local(self):
        with patch.object(Path, 'is_file', return_value=True), patch.object(hot.shutil, 'which', return_value='node'):
            for argv in (self.base + self.private[:4], self.base + self.private[2:],
                         self.base + self.private[:2] + self.private[4:],
                         self.base + self.private + ['--app-host', '127.0.0.1'],
                         self.base + self.private + ['--app-host', '8.8.8.8'],
                         self.base + self.private + ['--ssh-pid', '0'],
                         self.base + self.private + ['--users', '300', '--stock', '30'],
                         self.base[:-1] + self.private + ['--users', '20', '--stock', '5']):
                with self.subTest(argv=argv), self.assertRaises(ValueError):
                    hot.options(argv)
            self.assertEqual(hot.options(self.base + self.private).app_host, HOST)

    def simulate(self, *, peer=PEER, uuid=UUID, db_port=13411, lock_access=True, marker_id=17):
        batches, calls = [], []

        def execute(command, *, input=None, **kwargs):
            if command[0] == 'ss':
                return CompletedProcess(command, 0, stdout=peer)
            query = input.decode()
            batches.append(query)
            self.assertIn('--host=127.0.0.1', command)
            self.assertIn('--port=13411', command)
            self.assertIn('--skip-reconnect', command)
            self.assertIn(f"@@server_uuid='{UUID}'", query)
            self.assertIn('@@port=13411', query)
            self.assertIn('PREPARE ', query)
            if 'SELECT @@port' in query:
                reply = str(db_port)
            elif 'SHOW GLOBAL STATUS' in query:
                reply = 'Innodb_row_lock_waits\t3\nInnodb_row_lock_time\t7' if lock_access else ''
            elif 'INSERT INTO product' in query:
                reply = '4\t1234'
            elif 'DELETE FROM product' in query:
                reply = '0'
            elif 'SELECT product_id FROM v_active_product' in query:
                reply = str(marker_id)
            elif 'SELECT login_name' in query:
                reply = 'sensitive'
            else:
                self.fail('unexpected query')
            return CompletedProcess(command, 0, stdout=reply.encode())

        class Connection:
            def __init__(self, host, port, timeout):
                if (host, port) != (HOST, 18211):
                    raise ValueError

            def request(self, method, path, data, headers):
                calls.append((method, path))
                if method == 'GET':
                    self.status = 200
                    self.body = [dict(productId=17, stockQty=0, productName=path.split('=')[1] + ' 收纳盒 0000')]
                else:
                    self.status = 201
                    self.body = dict(userId=7, roleCode='customer', loginName=json.loads(data)['loginName'])

            def getresponse(self):
                return self

            def read(self):
                return json.dumps(self.body)

            def getheader(self, *_):
                return 'id=sensitive'

            def close(self):
                pass
        output = StringIO()
        with patch.object(Path, 'stat', return_value=os.stat_result([0o100600] + [0] * 9)), \
                patch.object(Path, 'read_text', return_value=CONFIG), \
                patch.object(hot.shutil, 'which', return_value='cli'), \
                patch.object(probe, 'listeners', return_value=DB_SOCKET), \
                patch.object(hot.subprocess, 'run', side_effect=execute), \
                patch.object(probe.Instance, 'query', side_effect=[[f'13411\t8.4.1\t{uuid}\t1\t1'], ['1\t1', '8\t3']]), \
                patch.object(probe.Instance, 'verify'), patch.object(probe, 'HTTPConnection') as catalog, \
                patch.object(hot, 'HTTPConnection', Connection), redirect_stderr(output), redirect_stdout(output):
            page = catalog.return_value.getresponse.return_value
            page.status = 200
            page.read.return_value = b'{"total":1,"items":[{"productId":8,"stockQty":3}]}'
            # 故意返回错误的首位顾客身份，断言只注册一人。
            code = hot.main(self.base + self.private)
        self.assertEqual(code, 1)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        result = json.loads(output.getvalue())
        self.assertFalse(result['passed'])
        if peer != PEER or uuid != UUID:
            self.assertEqual(result['preflight_stage'], 'listeners' if peer != PEER else 'instance')
        for private in ('sensitive', 'qa71', 'abcd', UUID, HOST, 'fake.cnf'):
            self.assertNotIn(private, output.getvalue())
        return calls, batches

    def test_uuid_or_tunnel_or_lock_probe_failure_blocks_both_db_and_http_writes(self):
        for change in (dict(uuid='00000000-bbbb-cccc-dddd-eeeeeeeeeeee'), dict(peer=PEER.replace(HOST, '10.0.0.1')),
                       dict(db_port=3306), dict(lock_access=False)):
            with self.subTest(change=change):
                calls, batches = self.simulate(**change)
                self.assertEqual(calls, [])
                self.assertFalse(any('INSERT' in q or 'DELETE' in q for q in batches))

    def test_private_fixture_and_cleanup_are_guarded_before_first_registration(self):
        calls, batches = self.simulate()
        self.assertEqual([method for method, _ in calls], ['GET', 'POST'])
        self.assertEqual(calls[-1][1], '/api/accounts')
        self.assertTrue(any('INSERT INTO product' in q for q in batches))
        self.assertTrue(any('DELETE FROM product' in q for q in batches))
        self.assertIn('SELECT login_name', batches[-1])

    def test_wrong_product_id_is_cleaned_up_without_registering_any_customer(self):
        calls, batches = self.simulate(marker_id=18)
        self.assertEqual([method for method, _ in calls], ['GET'])
        self.assertIn('DELETE FROM product', batches[-1])


class Preconnect(unittest.TestCase):
    def options(self, users, stock, *flags):
        args = ['--port', '18213', '--isolated-test-db', '--mysql', 'mysql', '--client-config', __file__,
                '--users', str(users), '--stock', str(stock), *flags]
        with patch.object(hot.shutil, 'which', return_value='node'):
            return hot.options(args)

    def test_fixed_tiers_and_one_tenth_stock_never_expand_the_threaded_mode(self):
        for n in (300, 1000, 3000, 10000):
            self.assertTrue(self.options(n, n // 10, '--preconnect').preconnect)
        self.assertFalse(self.options(500, 12).preconnect)
        for args in [(501, 50), (10000, 1000), (500, 50, '--preconnect'),
                     (300, 31, '--preconnect'), (1000, 99, '--preconnect'),
                     (300, 30, '--preconnect', '--port', '3306')]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.options(*args)

    def test_worker_reuses_socket_but_not_cookie_and_does_not_retry_a_write(self):
        with patch.object(hot, 'HTTPConnection') as client:
            conn = client.return_value
            response = conn.getresponse.return_value
            response.getheader.return_value = ''
            response.read.return_value = b''
            conn.request.side_effect = [None, TimeoutError, None]
            with hot.connections(18213, 1) as pool:
                for index in range(3):
                    job = pool.submit(hot.request, 18213, 'POST', '/api/me/addresses', {}, f'id={index}')
                    if index == 1:
                        with self.assertRaises(TimeoutError):
                            job.result()
                        self.assertTrue(conn.close.called)
                    else:
                        job.result()
            self.assertEqual(client.call_count, 1)
            self.assertEqual([c.args[3]['Cookie'] for c in conn.request.call_args_list], ['id=0', 'id=1', 'id=2'])
            self.assertGreaterEqual(conn.close.call_count, 2)

    def setUp(self):
        self.buyers = [hot.Buyer(i, 'buyer', f'id=sensitive{i}', f'request{i}') for i in (7, 8)]
        self.data = dict(preconnected=2, peakInFlight=2, launchSpanMs=5, sendSpanMs=7, results=[
            dict(status=200, startMs=3, sentMs=4, ms=14,
                 body=dict(orderId=51, groupId=31, productId=13, salePrice=2.5,
                           quantity=1, orderAmount=2.5, payStatus='UNPAID')),
            dict(status=409, startMs=8, sentMs=11, ms=13, body=dict(detail='样品 库存不足，请调整数量。')),
        ])

    def simulate(self, data):
        with patch.object(hot.subprocess, 'run') as driver:
            driver.return_value.stdout = json.dumps(data)
            samples, report = hot.preconnect(18213, 13, '样品', self.buyers, [b'{}', b'{}'])
            cmd, kwargs = driver.call_args
            self.assertNotIn('sensitive', str(cmd))
            self.assertEqual(kwargs['timeout'], 110)
            self.assertTrue(kwargs['capture_output'])
            self.assertEqual(json.loads(kwargs['input']), dict(isolated=True, port=18213, customers=[
                dict(cookie='id=sensitive7', payload='{}'), dict(cookie='id=sensitive8', payload='{}')]))
        self.assertNotIn('sensitive', json.dumps(report))
        self.assertNotIn('request7', json.dumps(report))
        return samples, report

    def test_individual_receipts_and_absolute_completion_latency(self):
        samples, report = self.simulate(self.data)
        self.assertEqual(samples[0].sale, hot.Sale(7, 'request7', 51, 31))
        self.assertEqual(samples[1].outcome, 'sold_out')
        self.assertEqual(report['peak_in_flight'], 2)
        self.assertEqual(report['launch_span_ms'], 5)
        self.assertEqual(report['send_span_ms'], 7)
        self.assertEqual(report['p99_ms'], 14)
        self.assertEqual(report['end_to_end_p95_ms'], 21)
        self.assertEqual(report['end_to_end_p99_ms'], 21)

    def test_private_origin_goes_to_node_only_in_the_pipe(self):
        with patch.object(hot.subprocess, 'run') as driver:
            driver.return_value.stdout = json.dumps(self.data)
            _, report = hot.preconnect(18211, 13, '样品', self.buyers, [b'{}', b'{}'], app_host=HOST)
            command, params = driver.call_args
            self.assertEqual(json.loads(params['input'])['appHost'], HOST)
            self.assertNotIn(HOST, str(command))
            self.assertNotIn(HOST, json.dumps(report))

    def test_connection_failure_is_not_a_send_and_does_not_drop_other_sales(self):
        self.data.update(preconnected=1, peakInFlight=1, launchSpanMs=0, sendSpanMs=0)
        self.data['results'][1] = dict(status=408, startMs=None, sentMs=None, ms=None, body=None)
        samples, report = self.simulate(self.data)
        self.assertIsNotNone(samples[0].sale)
        self.assertEqual(report['sent'], 1)
        self.assertEqual(report['counts']['timeout'], 1)

    def test_invalid_driver_output_is_not_reported_as_measured(self):
        for field, value in [('results', []), ('peakInFlight', 3), ('peakInFlight', 1), ('sendSpanMs', 5),
                             ('preconnected', 0), ('launchSpanMs', 6), ('ms', -1), ('ms', float('nan')),
                             ('sentMs', 20), ('sentMs', 2), ('startMs', False), ('sentMs', None)]:
            data = deepcopy(self.data)
            (data if field in data else data['results'][0])[field] = value
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                self.simulate(data)


class SplitSetup(unittest.TestCase):
    def setUp(self):
        self.first = hot.Buyer(1, 'first', 'id=1', 'token1')
        self.args = SimpleNamespace(app_host=HOST, port=18211, users=2, stock=1, preconnect=True)
        self.report = dict(passed=False)

    def test_six_bounded_workers_can_prepare_before_any_profile_reads(self):
        self.args.users = 7
        barrier = Barrier(6, timeout=2)

        def register(port):
            index = barrier.wait() + 2
            return hot.Buyer(index, str(index), f'id={index}', f'token{index}')

        with patch.object(hot, 'register', register), patch.object(hot, 'request', side_effect=AssertionError), \
                patch.object(hot, 'prepare', side_effect=lambda port, b, pid: str(b.uid).encode()):
            buyers, payloads = hot.prepare_split(self.args, self.first, 13, self.report, hot.perf_counter() + 30)
        self.assertEqual({b.uid for b in buyers}, set(range(1, 8)))
        self.assertEqual(payloads, [str(b.uid).encode() for b in buyers])
        self.assertEqual(self.report['keep_alive_profiles'], 0)

    def slow_setup(self, *, invalid_profile=False):
        clock, seen = [0], []
        first_ready, checked = Event(), Event()

        def prepare(port, buyer, pid):
            if buyer == self.first:
                first_ready.set()
            elif buyer.uid == 2:
                if not first_ready.wait(2):
                    raise AssertionError
                # 第三人仍在注册，先前已经就绪的首位顾客需保活。
                clock[0] = 601
            else:
                if not checked.wait(2):
                    raise AssertionError
            return str(buyer.uid).encode()

        def profile(port, method, path, *, cookie):
            seen.append((method, path, cookie))
            checked.set()
            return 200, dict(userId=2 if invalid_profile else 1, loginName='first'), ''

        self.args.users = 3
        later = [hot.Buyer(i, str(i), f'id={i}', f'token{i}') for i in (2, 3)]
        with patch.object(hot, 'perf_counter', side_effect=lambda: clock[0]), \
                patch.object(hot, 'register', side_effect=later), patch.object(hot, 'prepare', prepare), \
                patch.object(hot, 'request', profile):
            hot.prepare_split(self.args, self.first, 13, self.report, 3600)
        return seen

    def test_oldest_customer_is_kept_alive_and_checked_before_the_burst(self):
        self.assertEqual(self.slow_setup(), [('GET', '/api/me', 'id=1')])
        self.assertEqual(self.report['keep_alive_profiles'], 1)
        with self.assertRaises(ValueError):
            self.slow_setup(invalid_profile=True)

    def test_expired_budget_stops_before_registration(self):
        with patch.object(hot, 'request', side_effect=AssertionError), self.assertRaises(TimeoutError):
            hot.prepare_split(self.args, self.first, 13, self.report, hot.perf_counter() - 1)

    def test_late_registration_cannot_start_new_address_writes(self):
        clock = [0]
        first_ready = Event()
        addresses = []

        def register(port):
            if not first_ready.wait(2):
                raise AssertionError
            clock[0] = 3601
            return hot.Buyer(2, 'second', 'id=2', 'token2')

        def prepare(port, buyer, pid):
            addresses.append(buyer.uid)
            first_ready.set()
            return b'{}'

        with patch.object(hot, 'perf_counter', side_effect=lambda: clock[0]), \
                patch.object(hot, 'register', register), patch.object(hot, 'prepare', prepare), \
                self.assertRaises(TimeoutError):
            hot.prepare_split(self.args, self.first, 13, self.report, 3600)
        self.assertEqual(addresses, [1])

    def test_failed_setup_retains_elapsed_time_without_submitting_orders(self):
        with patch.object(hot, 'store') as store, patch.object(hot, 'product', return_value=13), \
                patch.object(hot, 'perf_counter', side_effect=[0, 3601]), \
                patch.object(hot, 'prepare_split', side_effect=TimeoutError), \
                patch.object(hot, 'preconnect', side_effect=AssertionError):
            store.return_value.check.return_value = dict(productId=13, productName='样品', stockQty=1, unitPrice=2.5)
            with self.assertRaises(TimeoutError):
                hot.run(self.args, self.first, self.report)
        self.assertEqual(self.report['phase'], 'prepare')
        self.assertEqual(self.report['prepare_ms'], 3601000)

    def test_duplicate_identity_cannot_write_a_second_address(self):
        for key in ('uid', 'cookie', 'login', 'token'):
            later = hot.Buyer(2, 'other', 'id=2', 'token2')._replace(**{key: getattr(self.first, key)})
            with self.subTest(key=key), patch.object(hot, 'register', return_value=later), \
                    patch.object(hot, 'prepare', return_value=b'{}') as prepare:
                with self.assertRaises(ValueError):
                    hot.prepare_split(self.args, self.first, 13, self.report, hot.perf_counter() + 30)
                self.assertEqual([call.args[1] for call in prepare.call_args_list], [self.first])

    def test_store_registration_addresses_orders_and_payment_share_verified_origin(self):
        destinations, paid = [], []

        class Connection:
            def __init__(self, host, port, timeout):
                destinations.append((host, port))

            def close(self):
                pass

            def request(self, method, path, data, headers):
                self.result, self.status = {}, 201
                if path == '/api/accounts':
                    self.result = dict(loginName=json.loads(data)['loginName'], userId=2, roleCode='customer')
                elif path == '/api/me/addresses' and method == 'GET':
                    self.result, self.status = [dict(addressId=22, revision=1)], 200
                elif method == 'PUT':
                    paid.append((path, headers['Cookie']))
                    self.status = 204

            def getresponse(self):
                return self

            def read(self):
                return json.dumps(self.result)

            def getheader(self, *_):
                return 'id=2'

        def send(port, pid, name, buyers, payloads, *, app_host):
            self.assertEqual((app_host, port), (HOST, 18211))
            self.assertEqual({json.loads(p)['expectedUserId'] for p in payloads}, {1, 2})
            return [hot.Sample('success', sale=hot.Sale(1, 'token1', 5, 9)), hot.Sample('sold_out')], \
                dict(counts=dict(success=1, sold_out=1, error=0, timeout=0, conflict=0))

        with patch.object(hot, 'HTTPConnection', Connection), patch.object(hot, 'store') as store, \
                patch.object(hot, 'product', return_value=13), patch.object(hot, 'locks', return_value=(1, 2)), \
                patch.object(hot, 'preconnect', send), patch.object(hot, 'snapshot'), \
                patch.object(hot, 'reconcile', return_value={'passed': True}):
            store.return_value.check.return_value = dict(productId=13, productName='样品', stockQty=1, unitPrice=2.5)
            hot.run(self.args, self.first, self.report)
            store.assert_called_once_with(18211, app_host=HOST)
        self.assertEqual(set(destinations), {(HOST, 18211)})
        self.assertEqual(paid, [('/api/me/groups/9/pay', 'id=1')])
        self.assertEqual(self.report['payment_counts']['success'], 1)
        self.assertEqual(self.report['prepared_buyers'], 2)


class Burst(unittest.TestCase):
    def test_connect_timeout_does_not_discard_other_results_or_count_as_a_send(self):
        buyers = [hot.Buyer(i, str(i), 'cookie', str(i)) for i in range(2)]
        with patch.object(hot, 'HTTPConnection') as client:
            conn = client.return_value
            conn.connect.side_effect = [TimeoutError(), None]
            conn.getresponse.return_value.status = 504
            conn.getresponse.return_value.read.return_value = b'gateway timeout'
            try:
                report = hot.summary(hot.burst(18121, 13, '样品', buyers, [b'{}', b'{}']))
            except Exception as error:
                self.fail(f'连接失败不应丢弃整批统计 {type(error).__name__}')
        self.assertEqual(report['sent'], 1)
        self.assertEqual(report['send_span_ms'], 0)
        self.assertEqual(report['counts']['timeout'], 2)

    def simulate(self, loser='sold_out', pay_code=204):
        # 两名顾客，只有第一位成交。其余分支只改传输结果，保持数据库样本不变。
        accounts = []
        tokens = {}
        settled = False

        class Connection:
            def __init__(self, host, port, timeout):
                if (host, port) != ('127.0.0.1', 18121):
                    raise ValueError

            def connect(self):
                pass

            def close(self):
                pass

            def request(self, method, path, body=None, headers=None):
                nonlocal settled
                data = json.loads(body) if body else {}
                self.status, self.result = 200, {}
                if (method, path) == ('GET', '/products?keyword=sensitive'):
                    self.result = [dict(productId=30, productName='sensitive 收纳盒 0000', stockQty=0)]
                    return
                if (method, path) == ('POST', '/api/accounts'):
                    accounts.append(data['loginName'])
                    self.status = 201
                    self.result = dict(userId=len(accounts), loginName=accounts[-1], roleCode='customer')
                    self.cookie = 'JSESSIONID=sensitive' + str(len(accounts)) + '; Path=/; HttpOnly'
                    return
                index = int(headers['Cookie'].split('sensitive')[1])
                if path == '/api/me/addresses':
                    if method == 'POST':
                        self.status = 201
                    else:
                        self.result = [dict(addressId=100 + index, revision=3)]
                elif (method, path) == ('POST', '/api/orders'):
                    tokens[index] = data['requestId']
                    if data != dict(productId=13, expectedUserId=index, confirmedPrice=2.5,
                                    requestId=tokens[index], quantity=1, addressId=100+index, revision=3):
                        raise ValueError
                    if index == 1:
                        self.result = dict(orderId=51, groupId=31, productId=13, salePrice=2.5,
                                           quantity=1, orderAmount=2.5, payStatus='UNPAID')
                    elif loser == 'timeout':
                        raise TimeoutError('sensitive')
                    else:
                        self.status = 409
                        self.result = dict(detail='样品 库存不足，请调整数量。' if loser == 'sold_out' else 'sensitive')
                elif (method, path, index) == ('PUT', '/api/me/groups/31/pay', 1):
                    self.status = pay_code
                    settled = pay_code == 204
                else:
                    raise ValueError

            def getresponse(self):
                return self

            def getheader(self, key, default=None):
                return getattr(self, 'cookie', default)

            def read(self):
                return json.dumps(self.result).encode()

        def rows():
            yield '3308'
            yield accounts[0]
            yield 'Innodb_row_lock_waits\t3\nInnodb_row_lock_time\t7'
            yield 'Innodb_row_lock_waits\t5\nInnodb_row_lock_time\t15'
            for _ in range(2):
                pay = ['PAID', 'TO_SHIP'] if settled else ['UNPAID', 'UNPAID']
                yield '\n'.join(json.dumps(x) for x in [
                    ['product', 16, 0, 2.5], ['ledger', 16, 'MANUAL', 0, 1, 1, None, 6],
                    ['ledger', 16, 'RESERVE', 1, -1, 0, 51, 1],
                    ['orders', 1, tokens[1], 51, 31, 1, tokens[1], 'DIRECT', *pay, 16, 13, 1, 2.5,
                     2.5 if settled else None]
                ])

        out = StringIO()
        with patch.object(catalog_probe, 'fixture', marker), patch.object(hot, 'HTTPConnection', Connection), \
                patch.object(hot, 'sql', side_effect=rows()), \
                patch.object(hot, 'store') as shop, patch.object(hot, 'product', return_value=13), redirect_stdout(out):
            shop.return_value.check.return_value = dict(productId=13, productName='样品', stockQty=1, unitPrice=2.5)
            code = hot.main(['--port', '18121', '--isolated-test-db', '--mysql', 'mysql',
                             '--client-config', __file__, '--users', '2', '--stock', '1'])
        self.assertNotIn('sensitive', out.getvalue())
        result = json.loads(out.getvalue())
        self.assertEqual(code, 0 if result['passed'] else 1)
        return result

    def test_only_winner_is_paid_after_the_burst(self):
        result = self.simulate()
        self.assertTrue(result['passed'], result)
        self.assertEqual(result['row_lock_waits'], 2)
        self.assertEqual(result['row_lock_ms'], 8)
        self.assertEqual(result['counts'], dict(success=1, sold_out=1, conflict=0, timeout=0, error=0))
        self.assertEqual(result['payment_counts']['success'], 1)
        self.assertEqual(result['final']['paid_amount'], 2.5)

    def test_other_errors_fail_even_when_the_ledger_matches(self):
        for loser in ('conflict', 'timeout'):
            with self.subTest(loser=loser):
                result = self.simulate(loser)
                self.assertEqual(result.get('counts', {}).get(loser), 1, result)
                self.assertTrue(result['final']['passed'])
                self.assertFalse(result['passed'])

    def test_failed_payment_is_separate_from_successful_reservation(self):
        result = self.simulate(pay_code=500)
        self.assertEqual(result.get('counts', {}).get('success'), 1, result)
        self.assertEqual(result['payment_counts']['error'], 1)
        self.assertFalse(result['passed'])


if __name__ == '__main__':
    unittest.main()
