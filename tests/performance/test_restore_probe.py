"""GG-033 离线演练，不连接数据库。"""
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import restore_probe


class RestoreTest(unittest.TestCase):
    def setUp(self):
        self.source = '[client]\nhost=127.0.0.1\nuser=root\npassword=private1\nport=13401'
        self.target = self.source.replace('private1', 'private2').replace('13401', '13402')
        self.origin = b'13401\t8.4.1\t11111111-1111-1111-1111-111111111111\t1\t1\n'
        self.empty = b'13402\t8.4.1\t22222222-2222-2222-2222-222222222222\t0\t0\n'
        self.dump = b'-- private_dump\n/*!50013 DEFINER=`old`@`localhost` SQL SECURITY INVOKER */\n'
        self.rows = b'2\n4\n99.99\t50.00\t0.00\n'
        self.tables = b'order_item\nproduct\n'
        self.args = ['--mysql', 'mysql', '--mysqldump', 'mysqldump', '--source-config', 'a.cnf',
                     '--target-config', 'b.cnf', '--isolated-test-db']

    def invoke(self, results):
        stream = io.StringIO()

        def execute(cmd, **opts):
            self.assertNotIn('private', str(cmd))
            self.assertTrue(opts['capture_output'] and opts['check'])
            value = next(results, None)
            self.assertIsNotNone(value, '意外连接或写入数据库')
            if isinstance(value, Exception):
                raise value
            return subprocess.CompletedProcess(cmd, 0, value)
        results = iter(results)
        with patch.object(Path, 'read_text', side_effect=[self.source, self.target]), \
             patch.object(subprocess, 'run', side_effect=execute) as calls, redirect_stdout(stream):
            code = restore_probe.main(self.args)
        self.assertNotIn('private', stream.getvalue())
        report = json.loads(stream.getvalue())
        self.assertEqual(report['ok'], code == 0)
        return report['ok'], calls.call_args_list

    def test_refuses_unsafe_options_before_connection(self):
        safe = self.target
        for target in (self.target.replace('13402', '3306'), self.target.replace('13402', '13401'),
                       self.target.replace('127.0.0.1', 'other'), self.target.replace('private2', 'private1'),
                       self.target.replace('13402', '13_402'), self.target.replace('private2', 'private1 # note'),
                       self.target + '\n[mysql]\nforce=1', self.target + '\n!include a.cnf'):
            self.target = target
            self.assertEqual(self.invoke([]), (False, []))
        self.target = safe
        self.args.pop()
        self.assertEqual(self.invoke([]), (False, []))

    def test_rejects_existing_schema_wrong_port_version_or_same_server(self):
        for target in (self.empty.replace(b'0\t0', b'1\t1'), self.empty.replace(b'0\t0', b'1\t0'),
                       self.empty.replace(b'13402', b'13403'), self.empty.replace(b'8.4.', b'8.0.'),
                       self.origin.replace(b'13401', b'13402').replace(b'1\t1\n', b'0\t0\n')):
            ok, calls = self.invoke([self.origin, target])
            self.assertFalse(ok)
            self.assertEqual(len(calls), 2)

    def exercise(self, restored):
        return self.invoke([self.origin, self.empty, b'', self.tables, self.rows, self.dump,
                            b'', b'', self.tables, restored])

    def test_safe_restore_and_both_verifiers(self):
        ok, calls = self.exercise(self.rows)
        self.assertTrue(ok)
        for i, config in [(2, 'a.cnf'), (7, 'b.cnf')]:
            self.assertIn('verify_database.py', str(calls[i].args[0]))
            self.assertIn(config, str(calls[i].args[0]))
        dump = calls[5].args[0]
        self.assertIn('--single-transaction', dump)
        self.assertIn('--tz-utc', dump)
        self.assertIn('--port=13401', dump)
        self.assertIn('--port=13402', calls[6].args[0])
        restore = calls[6].kwargs['input']
        self.assertIn(b'CREATE DATABASE shopping_lab', restore)
        self.assertIn(b'@@server_uuid', restore)
        self.assertNotIn(b'`old`', restore)
        self.assertIn(b'SQL SECURITY INVOKER', restore)

    def test_refuses_changed_counts_or_money_and_hides_errors(self):
        for rows in [self.rows.replace(b'4', b'3'), self.rows.replace(b'99.99', b'99.98'),
                     subprocess.CalledProcessError(1, ['private'], stderr=b'private')]:
            self.assertFalse(self.exercise(rows)[0])

    def test_source_verification_failure_or_empty_dump_never_reaches_restore(self):
        failure = subprocess.CalledProcessError(1, ['private'], stderr=b'private')
        for results in ([self.origin, self.empty, failure],
                        [self.origin, self.empty, b'', self.tables, self.rows, b'']):
            ok, calls = self.invoke(results)
            self.assertFalse(ok)
            self.assertEqual(len(calls), len(results))


if __name__ == '__main__':
    unittest.main()
