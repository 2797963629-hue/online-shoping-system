"""GG-042 仅使用合成的 SSH、MySQL、HTTP 和 Node 响应，不访问网络或测试库。"""
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from http.client import HTTPConnection
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import capacity
import split_preflight as probe
from test_split_preflight import CONFIG, DB_SOCKET, HOST, PEER, UUID


BASE = ['capacity.py', '--port', '18211', '--client-config', 'fake.cnf', '--mysql', 'mysql',
        '--isolated-test-db', '--customers']
DIRECT = ['--app-host', HOST, '--ssh-pid', '70', '--server-uuid', UUID]


class PrivateCapacityTest(unittest.TestCase):
    def test_registration_progress_keeps_real_private_seller_session_live(self):
        owner = Mock(user='fixture-merchant')
        owner.check.return_value = {'loginName': owner.user}
        session = capacity.SellerSetup(owner)
        session.observe({'accounts': 1000})
        session.observe({'accounts': 2000})
        setup = dict(accounts=2000, setup_seconds=400, keepAliveProfiles=235)
        session.observe(setup)
        self.assertEqual(setup['sellerKeepAliveProfiles'], 2)
        session.observe({'phase': 'change'})
        session.observe({'accounts': 2000, 'passed': True})
        self.assertEqual(owner.check.call_count, 2)
        owner.check.assert_called_with('/api/me')
        owner.check.return_value['loginName'] = 'someone-else'
        with self.assertRaises(ValueError):
            capacity.SellerSetup(owner).observe({'accounts': 1000})

    def cli(self, argv, uuid=UUID, peer=PEER):
        @contextmanager
        def fixture(args, size):
            print(json.dumps(dict(visible=size, inserted=1003, image_storage_bytes=1024)))
            yield 'sample'

        def execute(command, *, input=None, **kwargs):
            if command[0] == 'ss':
                return subprocess.CompletedProcess(command, 0, stdout=peer)
            self.assertIn('--host=127.0.0.1', command)
            self.assertIn('--port=13411', command)
            self.assertIn('--skip-reconnect', command)
            self.assertNotIn(HOST, str(command))
            self.assertNotIn('abcd', str(command))
            guard, _ = input.decode().split('SELECT @@port')
            self.assertIn(f"@@server_uuid='{UUID}'", guard)
            self.assertIn('@@port=13411', guard)
            self.assertIn('PREPARE ', guard)
            return subprocess.CompletedProcess(command, 0, stdout=b'13411\n')

        out = io.StringIO()
        with patch.object(sys, 'argv', argv), patch.object(capacity.shutil, 'which', return_value='cli'), \
             patch.object(Path, 'stat', return_value=os.stat_result([0o100600] + [0] * 9)), \
             patch.object(Path, 'read_text', return_value=CONFIG), \
             patch.object(probe, 'listeners', return_value=DB_SOCKET), \
             patch.object(subprocess, 'run', side_effect=execute), \
             patch.object(probe.Instance, 'query', side_effect=[[f'13411\t8.4.1\t{uuid}\t1\t1'],
                                                              ['1\t1', '8\t3']]), \
             patch.object(probe.Instance, 'verify', return_value=None), \
             patch.object(probe, 'HTTPConnection') as conn, \
             patch.object(capacity, 'fixture', fixture), \
             patch.object(capacity, 'run', side_effect=lambda args, tag: args.app_host == HOST), \
             redirect_stdout(out), redirect_stderr(out):
            reply = conn.return_value.getresponse.return_value
            reply.status = 200
            reply.read.return_value = b'{"total":1,"items":[{"productId":8,"stockQty":3}]}'
            try:
                capacity.main()
            except SystemExit as stop:
                self.assertNotIn('inserted', out.getvalue(), '身份核验失败后仍造数')
                self.assertEqual(stop.code, 2)
                return False
        self.assertNotIn(HOST, out.getvalue())
        self.assertIn('inserted', out.getvalue())
        return True

    def test_cli_rechecks_tunnel_and_instance_before_fixtures(self):
        self.assertTrue(self.cli(BASE + DIRECT))
        self.assertFalse(self.cli(BASE + DIRECT, uuid='00000000-bbbb-cccc-dddd-eeeeeeeeeeee'))
        self.assertFalse(self.cli(BASE + DIRECT, peer=PEER.replace(HOST, '10.0.0.1')))
        for invalid in (BASE[:-1] + DIRECT, BASE[:-2] + ['--customers'] + DIRECT,
                        BASE + DIRECT[:4], BASE + DIRECT[:2] + DIRECT[4:], BASE + DIRECT[2:],
                        BASE + ['--app-host', '8.8.8.8'] + DIRECT[2:]):
            with self.subTest(flags=invalid):
                self.assertFalse(self.cli(invalid))

    def test_redirects_cannot_move_catalog_or_login_to_another_origin(self):
        destinations = []

        def connect(conn):
            destinations.append((conn.host, conn.port))
            reply = (b'HTTP/1.1 302 Found\r\nLocation: http://192.0.2.1:1234/new\r\n'
                     b'Content-Length: 0\r\nConnection: close\r\n\r\n')
            conn.sock = SimpleNamespace(sendall=lambda data: None, makefile=lambda mode: io.BytesIO(reply),
                                        close=lambda: None)

        with patch.object(HTTPConnection, 'connect', connect):
            with self.assertRaises(AssertionError):
                capacity.fetch(18211, '/products', app_host=HOST)
            with self.assertRaisesRegex(RuntimeError, 'HTTP 302'):
                capacity.store(18211, app_host=HOST)
        self.assertEqual(destinations, [(HOST, 18211), (HOST, 18211)])

    def test_batch_registration_stock_refresh_and_driver_share_the_verified_origin(self):
        for seconds, stock in ((60, 20), (180, 20), (900, 20), (1800, 40)):
            with self.subTest(seconds=seconds):
                self.check_batch(seconds, stock)

    def check_batch(self, seconds, stock):
        tag = 'qa71abcdef012345'
        items = [dict(productId=i, productName=tag+' sample', stockQty=1) for i in range(1, 1001)]
        products, stocks = [], []

        def respond(path, body):
            if path.startswith('/products?'):
                return items + products[1:]
            if path.startswith('/products/page?'):
                return {'total': 1001}
            if path == '/products/categories':
                return [{'categoryId': 20}]
            if path == '/api/me/shop':
                return {'application': {'applicationId': 17}}
            if path == '/api/merchant/products':
                products.append(dict(productId=1001+len(products), productName=body['productName'], stockQty=1))
            if path == '/api/merchant/catalog':
                return {'products': products}
            if path.endswith('/stock'):
                stocks.append((path, body['delta']))
            return {}

        def connect(conn):
            self.assertEqual((conn.host, conn.port), (HOST, 18211))
            raw = bytearray()

            def makefile(mode):
                header, body = raw.split(b'\r\n\r\n', 1)
                path = header.split()[1].decode()
                data = json.dumps(respond(path, json.loads(body) if body else None)).encode()
                return io.BytesIO(b'HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n' + data)

            conn.sock = SimpleNamespace(sendall=raw.extend, makefile=makefile, close=lambda: None)

        args = SimpleNamespace(app_host=HOST, port=18211, customers=True, streams=True, storefront=True,
                               burst=False, combined=False, users=20, seconds=seconds, rps=2, stagger='candidate')
        out = io.StringIO()
        with patch.object(HTTPConnection, 'connect', connect), \
             patch.object(capacity, 'sql', return_value=' '.join(map(str, range(1, 1001)))), \
             patch.object(capacity, 'db_cost', return_value=(1, 1, 1)), \
             patch.object(capacity, 'reconcile', return_value={'reconciled': True}), \
             patch.object(subprocess, 'Popen') as proc, redirect_stdout(out):
            child = proc.return_value.__enter__.return_value
            child.returncode = 0
            child.stdout = ['{"phase":"change"}', '{"passed":true}']
            self.assertTrue(capacity.run(args, tag))
            config = json.loads(child.stdin.write.call_args.args[0])
        self.assertEqual((config['appHost'], config['port'], config['triggerId']), (HOST, 18211, 1002))
        self.assertTrue(config['streams'])
        self.assertEqual(config['seconds'], seconds)
        self.assertEqual(stocks, [('/api/merchant/products/1001/stock', stock),
                                  ('/api/merchant/products/1002/stock', 1),
                                  ('/api/merchant/products/1002/stock', 1)])
        self.assertNotIn(HOST, out.getvalue())
