"""GG-028 用合成的 MySQL 行验证差值、隔离和输出安全。"""
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import db_cost


class DbCostTest(unittest.TestCase):
    config = '[client]\nhost=127.0.0.1\nuser=root\npassword=private\nport=13411'
    server = '13411\t8.4.1\t11111111-1111-1111-1111-111111111111\t1\t1\n'
    initial = ('1500\t60\t1\t0\t10.000000\t2\t7\t103\t0\n'
               + 'a' * 64 + '\tproduct_lock\t5\t3000000000\t1000000\t21\t1\t0\n')
    final = ('1560\t120\t1\t0\t10.000000\t3\t9\t109\t1\n'
             + 'a' * 64 + '\tproduct_lock\t7\t11250000000\t3000000\t26\t1\t0\n'
             + 'b' * 64 + '\tread\t1\t2500000000\t0\t500\t1\t1\n')

    def invoke(self, rows, before=None, config=None, server=None, isolated=True):
        args = ['--mysql', 'mysql', '--client-config', 'test.cnf']
        if isolated:
            args.append('--isolated-test-db')
        files = [config or self.config]
        if before:
            args += ['--before', 'before.json']
            files.append(json.dumps(before))
        outputs = iter([server or self.server, rows])

        def execute(command, **options):
            self.assertNotIn('private', str(command))
            self.assertIn('--host=127.0.0.1', command)
            self.assertIn('--port=13411', command)
            self.assertTrue(options['capture_output'] and options['check'])
            for statement in options['input'].decode().split(';'):
                self.assertTrue(not statement.strip() or statement.strip().upper().startswith('SELECT '))
            response = next(outputs)
            if isinstance(response, Exception):
                raise response
            return subprocess.CompletedProcess(command, 0, response.encode())

        stream = io.StringIO()
        with patch.object(Path, 'read_text', side_effect=files), redirect_stdout(stream), \
                patch.object(subprocess, 'run', side_effect=execute):
            status = db_cost.main(args)
        output = stream.getvalue()
        for secret in ('private', '11111111-1111', '13411'):
            self.assertNotIn(secret, output)
        result = json.loads(output)
        self.assertEqual(status == 0, result['ok'])
        return result

    def test_separates_global_waits_and_statement_costs(self):
        before = self.invoke(self.initial)
        self.assertTrue(before['ok'])
        report = self.invoke(self.final, before)
        self.assertEqual(report['elapsed_s'], 60)
        self.assertEqual(report['mysql'], dict(slow_queries=1, long_query_s=10, row_lock_waits=2,
                                               row_lock_ms=6, product_waiters_at_end=1))
        self.assertEqual(report['total'], dict(calls=3, elapsed_ms=10.75, table_lock_ms=0.002,
                                               rows_examined=505, no_index=1, errors=1))
        self.assertEqual(report['by_cost'][0]['kind'], 'product_lock')
        self.assertEqual(report['by_cost'][0]['mean_ms'], 4.125)
        self.assertEqual(report['by_cost'][1]['rows_examined'], 500)

    def test_rejects_reset_lost_digest_and_incomplete_samples(self):
        before = self.invoke(self.initial)
        for invalid in (self.final.replace('120', '1'), self.final.replace('120\t1\t0', '120\t0\t0'),
                        self.final.replace('120\t1\t0', '120\t1\t2'), self.final.replace('109', '3'),
                        self.final.replace('26', '20'), self.final.replace('a' * 64, 'c' * 64),
                        self.final.replace('read', 'private'), self.final[:-4]):
            with self.subTest(first_line=invalid.splitlines()[0]):
                self.assertFalse(self.invoke(invalid, before)['ok'])
        self.assertFalse(self.invoke(self.final, before, server=self.server.replace('1111', '2222'))['ok'])

    def test_refuses_unsafe_or_unconfirmed_target_and_redacts_client_failures(self):
        self.assertFalse(self.invoke(self.initial, isolated=False)['ok'])
        for bad in (self.config.replace('127.0.0.1', 'example.org'), self.config.replace('13411', '3306'),
                    self.config + '\n!include private.cnf'):
            self.assertFalse(self.invoke(self.initial, config=bad)['ok'])
        self.assertFalse(self.invoke(self.initial, server=self.server.replace('13411', '3306'))['ok'])
        self.assertFalse(self.invoke(subprocess.CalledProcessError(1, ['private']))['ok'])

    def test_invalid_counters_cannot_be_a_baseline(self):
        for bad in (self.initial.replace('10.000000', 'NaN'), self.initial.replace('103', '-1'),
                    self.initial.replace('21', '-1'), self.initial.replace('1500', '0')):
            self.assertFalse(self.invoke(bad)['ok'])

    def test_empty_interval_does_not_recount_old_statements(self):
        before = self.invoke(self.initial)
        idle = self.invoke(self.initial, before)
        self.assertEqual(idle['total']['calls'], 0)
        self.assertEqual(idle['by_cost'], [])
        self.assertNotIn('server', idle)
