"""GG-021 两个独立 SSH 转发端口，只用合成快照，不运行隧道。"""
import io
import json
import os
from contextlib import redirect_stdout
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import split_preflight as probe


SOCKETS = ('LISTEN 0 128 127.0.0.1:18211 0.0.0.0:* users:(("ssh",pid=70,fd=4))\n'
           'LISTEN 0 128 127.0.0.1:13411 0.0.0.0:* users:(("ssh",pid=70,fd=5))\n'
           'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n')
CONFIG = '[client]\nhost=127.0.0.1\nuser=gougo_load\nport=13411\npassword=' + 'abcd' * 10
UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'


class SplitPreflightTest(unittest.TestCase):
    def test_only_two_matching_ssh_loopback_listeners(self):
        probe.check_listeners(SOCKETS, 70, 18211, 13411)
        probe.check_listeners(SOCKETS.replace('LISTEN', 'tcp  LISTEN'), 70, 18211, 13411)
        for unsafe in (SOCKETS.replace('127.0.0.1:13411', '[::]:13411'),
                       SOCKETS.replace('127.0.0.1', '0.0.0.0'), SOCKETS.replace('ssh', 'mysqld'),
                       SOCKETS.replace('70,fd=4', '71,fd=4'), SOCKETS.splitlines()[0],
                       SOCKETS.replace('LISTEN', 'ESTAB'),
                       SOCKETS + 'LISTEN 0 128 *:13411 *:*\n'):
            with self.assertRaises(ValueError):
                probe.check_listeners(unsafe, 70, 18211, 13411)

    def test_refuses_unsafe_client_or_same_ports(self):
        self.assertEqual(probe.database_port(CONFIG, 18211), 13411)
        for unsafe in (CONFIG.replace('13411', '3306'), CONFIG.replace('13411', '18211'),
                       CONFIG.replace('127.0.0.1', 'example.org'), CONFIG.replace('13411', '13_411'),
                       CONFIG + '\n!include other.cnf', CONFIG + '\n[mysql]\nport=3306',
                       CONFIG.replace('gougo_load', 'root')):
            with self.assertRaises(ValueError):
                probe.database_port(unsafe, 18211)
        for port in (0, 8080, 65536):
            with self.assertRaises(ValueError):
                probe.database_port(CONFIG, port)

    def run_probe(self, *, uuid=UUID, status=200, rows=('1\t2', '22\t3'), mode=0o100600,
                  enabled=1, verified=True):
        args = ['--isolated-test-db', '--port', '18211', '--client-config', 'fake.cnf',
                '--mysql', 'mysql', '--server-uuid', UUID, '--ssh-pid', '70']
        buf = io.StringIO()
        with patch.object(Path, 'stat', return_value=os.stat_result([mode] + [0] * 9)), \
             patch.object(Path, 'read_text', return_value=CONFIG), \
             patch.object(probe, 'listeners', return_value=SOCKETS), \
             patch.object(probe.Instance, 'query', side_effect=[
                 [f'13411\t8.4.1\t{uuid}\t1\t1'], [f'{enabled}\t2', *rows]]), \
             patch.object(probe.Instance, 'verify', side_effect=None if verified else
                          subprocess.CalledProcessError(1, 'abcd')), \
             patch.object(probe, 'HTTPConnection') as conn, redirect_stdout(buf):
            reply = conn.return_value.getresponse.return_value
            reply.status = status
            reply.read.return_value = (b'{"total":2,"items":[{"productId":1,"stockQty":2},'
                                       b'{"productId":22,"stockQty":3}]}')
            code = probe.main(args)
        self.assertNotIn(UUID, buf.getvalue())
        self.assertNotIn('abcd', buf.getvalue())
        result = json.loads(buf.getvalue())
        self.assertEqual(result['ok'], code == 0)
        return result

    def test_checks_instance_then_catalog_and_reports_monitor_scope(self):
        result = self.run_probe()
        self.assertTrue(result['ok'])
        self.assertEqual(result['memory_guard'], 'load_host_only')
        self.assertFalse(self.run_probe(uuid='11111111-bbbb-cccc-dddd-eeeeeeeeeeee')['ok'])
        self.assertFalse(self.run_probe(status=302)['ok'])
        self.assertFalse(self.run_probe(rows=['1\t2', '22\t4'])['ok'])

    def test_rejects_unprotected_file_and_missing_instrumentation(self):
        for mode in (0o100664, 0o100644, 0o040700):
            self.assertEqual(self.run_probe(mode=mode), {'ok': False, 'stage': 'config'})
        self.assertEqual(self.run_probe(enabled=0), {'ok': False, 'stage': 'catalog'})
        self.assertEqual(self.run_probe(verified=False), {'ok': False, 'stage': 'schema'})

    def test_missing_confirmation_cannot_open_connections(self):
        with patch.object(probe, 'listeners', side_effect=AssertionError), \
             patch.object(subprocess, 'run', side_effect=AssertionError), \
             patch.object(probe, 'HTTPConnection', side_effect=AssertionError), redirect_stdout(io.StringIO()):
            code = probe.main(['--port', '18211', '--client-config', 'fake.cnf',
                               '--mysql', 'mysql', '--server-uuid', UUID, '--ssh-pid', '70'])
        self.assertNotEqual(code, 0)
