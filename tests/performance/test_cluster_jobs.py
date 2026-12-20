"""Offline fault cases for the dual-scheduler probe."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

import cluster_jobs as jobs


ARGS = ['--port', '18212', '--peer', '18312', '--compose', '--isolated-test-db']


class ClusterJobsTest(unittest.TestCase):
    def test_explicit_distinct_nodes_and_project(self):
        with patch.dict(os.environ, COMPOSE_PROJECT_NAME='gougo-ci-12'):
            args = jobs.options(ARGS)
            command, port = jobs.command(args)
            self.assertEqual(command[:5], ['docker', 'compose', 'exec', '-T', 'db'])
            self.assertEqual(port, 3306)
            for bad in [ARGS[:-1], ARGS + ['--port', '18312'], ARGS + ['--peer', '8080'],
                        ARGS + ['--port', '80'], ARGS + ['--peer', '65536']]:
                with self.assertRaises(ValueError):
                    jobs.options(bad)
        for project in ['', 'default', 'gougo', 'shop-production']:
            with patch.dict(os.environ, COMPOSE_PROJECT_NAME=project), self.assertRaises(ValueError):
                jobs.command(args)

    def test_incorrect_node_stops_before_orders(self):
        def query(sql):
            if 'INSERT INTO product' in sql:
                return [('1', '93')]
            return [('1',)]

        with patch.object(jobs, 'read_marker', side_effect=lambda port, pid: 'tag' if port == 18212 else 'old'):
            with self.assertRaises(ValueError):
                jobs.prove_nodes(query, (18212, 18312), 'tag')

    def test_local_client_cannot_reuse_an_application_port(self):
        args = jobs.options(['--port', '18212', '--peer', '18312', '--isolated-test-db',
                             '--mysql', 'mysql', '--client-config', 'synthetic.cnf'])
        with patch.object(Path, 'is_file', return_value=True):
            for port in (3306, 18212, 18312):
                data = f'[client]\nuser=root\nhost=127.0.0.1\nport={port}\npassword=fake'
                with patch.object(Path, 'read_text', return_value=data), self.assertRaises(ValueError):
                    jobs.command(args)
            with patch.object(Path, 'read_text', return_value=data.replace('18312', '13412')):
                command, port = jobs.command(args)
                self.assertEqual(port, 13412)
                self.assertIn('--port=13412', command)
                self.assertNotIn('fake', str(command))

    def test_two_schedulers_required_and_lock_released_after_timeout(self):
        calls = []

        def query(sql):
            calls.append(sql)
            return [('1',)]

        with patch.object(jobs, 'monotonic', side_effect=[0, 30]):
            with self.assertRaises(TimeoutError):
                jobs.compete(query, 'checkout_group', 42, 'UPDATE fixture')
        self.assertEqual(calls[-1], 'ROLLBACK')

    def test_third_waiter_is_not_a_two_node_execution(self):
        only_one = [('1',)]
        query = Mock(side_effect=[only_one, only_one, [('3',)], [('2',)], [], only_one])
        with patch.object(jobs, 'sleep'), self.assertRaises(ValueError):
            jobs.compete(query, 'sales_order', 42, 'UPDATE fixture')

    def test_rejects_shortened_deadline_not_scoped_to_one_order(self):
        for changed in ('0', '2'):
            with self.assertRaises(ValueError):
                jobs.compete(lambda sql: [(changed,)], 'sales_order', 42, 'UPDATE fixture')

    def test_release_once_and_no_payment(self):
        events = [('UNPAID', '0'), ('EXPIRED', '1')]
        logs = [('RESERVE', '8', '-2', '6', '0'), ('RELEASE', '6', '2', '8', '1')]
        jobs.verify_result(False, 'EXPIRED', 'EXPIRED', 8, events, logs, [], [])
        variants = [(events, logs + logs[1:], [], 8), (events + events[1:], logs, [], 8),
                    (events, logs, [('2.00',)], 8), (events, logs[:1], [], 6),
                    ([events[0], ('EXPIRED', '0')], logs, [], 8)]
        for history, ledger, payment, stock in variants:
            with self.assertRaises(ValueError):
                jobs.verify_result(False, 'EXPIRED', 'EXPIRED', stock, history, ledger, payment, [])

    def test_auto_refund_once_without_adding_uninspected_inventory(self):
        events = [('UNPAID', '0'), ('TO_SHIP', '0'), ('SHIPPED', '0'), ('REFUNDED', '1')]
        logs = [('RESERVE', '8', '-2', '6', '0')]
        refund = [('TIMEOUT', '2.00')]
        jobs.verify_result(True, 'PAID', 'REFUNDED', 6, events, logs, [('2.00',)], refund)
        for stock, rows in [(8, refund), (6, []), (6, refund * 2), (6, [('TIMEOUT', '1.00')])]:
            with self.assertRaises(ValueError):
                jobs.verify_result(True, 'PAID', 'REFUNDED', stock, events, logs, [('2.00',)], rows)

    def test_failure_output_is_sanitized(self):
        output = StringIO()
        with patch.object(jobs, 'command', side_effect=RuntimeError('private')), redirect_stdout(output):
            self.assertEqual(jobs.main(ARGS), 1)
        self.assertFalse(json.loads(output.getvalue())['passed'])
        self.assertNotIn('private', output.getvalue())
