from contextlib import redirect_stderr, redirect_stdout
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cluster_failover as verify


class Failover(unittest.TestCase):
    def exercise(self, *, recovery=None, failure=None, expected=0, verify_routes=True, bad_cookie=False):
        """Drive the CLI with a virtual clock and synthetic HTTP responses only."""
        phases, reads, logins = [], [], []
        elapsed = [0]
        output, errors = io.StringIO(), io.StringIO()
        app, peer, gateway = 18212, 18312, 18412
        a, b = '172.20.0.3:8080', '172.20.0.4:8080'

        def sleep(seconds):
            elapsed[0] += seconds

        def signal():
            phase = output.getvalue().splitlines()[-1]
            phases.append(phase)
            return phase

        def connection(host, port, timeout):
            self.assertEqual(host, '127.0.0.1')
            phase = phases[-1] if phases else 'setup'
            reply = SimpleNamespace(status=200)
            headers = []
            uid = 7

            def request(method, path, body, auth):
                nonlocal uid
                if method == 'POST':
                    logins.append((phase, port))
                    headers.append(('Set-Cookie', 'sid=secret-token; $secret=secret-token' if bad_cookie
                                    else 'sid=secret-token; Path=/'))
                elif path == '/products/categories':
                    if (phase, port) in (('app-down', app), ('peer-down', peer)):
                        raise ConnectionRefusedError
                else:
                    self.assertEqual(auth['Cookie'], 'sid=secret-token')
                    if phase == 'sessions-down':
                        reply.status = 503
                    if phase == 'sessions-up' and len(logins) == 1:
                        reply.status = 401
                    if port == gateway:
                        index = reads.count(phase)
                        reads.append(phase)
                        if phase in ('app-up', 'peer-up'):
                            route = recovery(index, a, b) if recovery else (a if index == 0 else b)
                            if route is not None:
                                headers.append(('X-Gougo-Test-Upstream', route))
                        if failure and failure[:2] == (phase, index):
                            reply.status, uid = failure[2:]

            reply.getheaders = lambda: headers
            reply.read = lambda: json.dumps({'userId': uid}).encode()
            return SimpleNamespace(request=request, getresponse=lambda: reply, close=lambda: None)

        args = ['--port', str(app), '--peer', str(peer), '--gateway', str(gateway), '--isolated-test-db']
        if verify_routes:
            args.append('--verify-upstreams')
        clock = SimpleNamespace(monotonic=lambda: elapsed[0], sleep=sleep)
        with patch.object(verify, 'HTTPConnection', connection), patch.object(verify, 'time', clock), \
             patch('builtins.input', signal), redirect_stdout(output), redirect_stderr(errors):
            code = verify.main(args)
        self.assertEqual(code, expected)
        self.assertNotRegex(output.getvalue() + errors.getvalue(), r'172\.20\.|secret-token|userId')
        if not expected:
            self.assertEqual(phases, ['app-down', 'app-up', 'peer-down', 'peer-up', 'sessions-down', 'sessions-up'])
            self.assertEqual(logins, [('setup', app), ('sessions-up', gateway)])
            self.assertEqual((reads.count('app-down'), reads.count('peer-down')), (4, 4))
            self.assertTrue(json.loads(output.getvalue().splitlines()[-1])['passed'])
        return phases, reads, elapsed[0], errors.getvalue()

    def test_recovery_requires_two_successful_final_hops_after_retry_chains(self):
        _, reads, _, _ = self.exercise(recovery=lambda i, a, b: [a+', '+b, b, a][min(i, 2)])
        self.assertEqual((reads.count('app-up'), reads.count('peer-up')), (3, 3))

    def test_recovery_can_take_longer_than_four_seconds(self):
        _, _, elapsed, _ = self.exercise(recovery=lambda i, a, b: a if i < 20 else b)
        self.assertEqual(elapsed, 10)

    def test_bad_session_cookie_does_not_escape_in_diagnostics(self):
        phases, _, _, error = self.exercise(bad_cookie=True, expected=1)
        self.assertEqual(phases, [])
        self.assertIn('setup', error)

    def test_only_one_live_upstream_times_out_before_stopping_the_survivor(self):
        phases, _, elapsed, error = self.exercise(recovery=lambda i, a, b: a+', '+b, expected=1)
        self.assertEqual(phases, ['app-down', 'app-up'])
        self.assertEqual(elapsed, 20)
        self.assertIn('app-up', error)
        self.assertIn('timeout', error)

    def test_missing_or_malformed_ci_header_cannot_prove_recovery(self):
        for value in (None, '', 'bad', '172.20.0.3:1234', '172.20.0.3:8080, '):
            with self.subTest(value=value):
                phases, _, _, error = self.exercise(recovery=lambda i, a, b: value, expected=1)
                self.assertEqual(phases, ['app-down', 'app-up'])
                self.assertIn('app-up', error)

    def test_during_outage_get_failures_are_not_retried(self):
        phases, reads, _, error = self.exercise(failure=('peer-down', 1, 504, 7), expected=1)
        self.assertEqual(phases[-1], 'peer-down')
        self.assertEqual(reads.count('peer-down'), 2)
        self.assertIn('peer-down', error)
        self.assertIn('504', error)

    def test_wrong_session_during_recovery_and_old_session_after_restart_fail(self):
        for phase, status, uid in (('app-up', 200, 8), ('peer-up', 401, 7), ('sessions-up', 200, 7)):
            with self.subTest(phase=phase):
                _, reads, _, error = self.exercise(failure=(phase, 0, status, uid), expected=1)
                self.assertEqual(reads.count(phase), 1)
                self.assertIn(phase, error)

    def test_plain_gateway_needs_no_instrumentation(self):
        self.exercise(verify_routes=False, recovery=lambda i, a, b: None)

    def test_loopback_ports_are_distinct(self):
        for ports in [(18212, 18212, 18412), (80, 18312, 18412), (8080, 18312, 18412)]:
            with self.assertRaises(ValueError):
                verify.check_ports(*ports, True)
        with self.assertRaises(ValueError):
            verify.check_ports(18212, 18312, 18412, False)

    @patch('builtins.input', return_value='unexpected')
    def test_requires_matching_signal(self, _):
        with self.assertRaises(ValueError):
            verify.barrier('app-down')

    def test_missing_503_is_not_a_success(self):
        pending = [18212, 18312]

        def fake(port, path, cookie=None, login=False):
            if path == '/products/categories':
                if pending and pending[0] == port:
                    pending.pop(0)
                    raise ConnectionRefusedError
                return 200, [], None
            return 200, {'userId': 1}, 'session'

        with patch.object(verify, 'request', side_effect=fake), patch.object(verify, 'barrier'), patch('time.sleep'):
            with self.assertRaises(ValueError):
                verify.run(18212, 18312, 18412)
        self.assertFalse(pending)
