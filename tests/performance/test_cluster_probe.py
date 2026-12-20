"""GG-034 仅离线运行，无网络和数据库。"""
from contextlib import redirect_stdout
from http.client import HTTPMessage
from io import StringIO
from json import loads
from queue import Queue
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request

import cluster_probe as probe
import test_events


ARGS = ['--port', '18212', '--peer', '18312', '--isolated-test-db']


class ClusterChecks(TestCase):
    def test_requires_distinct_isolated_loopback_ports(self):
        self.assertEqual(probe.options(ARGS + ['--gateway', '18412']).gateway, 18412)
        for values in (ARGS[:-1], ARGS + ['--gateway', '18212'],
                       ARGS[:3] + ['18212', ARGS[4]],
                       ARGS + ['--gateway', '8080'], ARGS + ['--gateway', '66000']):
            with self.subTest(args=values), self.assertRaises(ValueError):
                probe.options(values)

    def test_copy_retains_previous_cookie_on_rotation_and_refuses_redirects(self):
        with patch.object(probe.Session, 'send', return_value=(200, {})):
            first = probe.Client(18212, 'fixture')
        source = Request(first.base + '/api/session')
        header = HTTPMessage()
        header.add_header('Set-Cookie', 'CUSTOM=old; Path=/; HttpOnly')
        for cookie in first.jar.make_cookies(SimpleNamespace(info=lambda: header), source):
            first.jar.set_cookie(cookie)
        second = first.on(18312)
        on_peer = Request(second.base + '/api/me')
        second.jar.add_cookie_header(on_peer)
        self.assertEqual(on_peer.get_header('Cookie'), 'CUSTOM=old')
        second.jar.clear()
        request = Request(first.base + '/api/me')
        first.jar.add_cookie_header(request)
        self.assertEqual(request.get_header('Cookie'), 'CUSTOM=old')
        # No outbound connection even if redirect handling regresses.
        headers = HTTPMessage()
        headers['Location'] = 'http://127.0.0.1:8080/api/session'
        with patch.object(first.client, 'open', side_effect=AssertionError('redirect followed')):
            with self.assertRaises(HTTPError):
                first.client.error('http', request, StringIO(''), 302, '', headers)

    def test_gateway_must_use_login_session_not_registration(self):
        # 代理登录缺失 Set-Cookie 时，不允许沿用注册自动建立的会话。
        args = probe.options(ARGS + ['--gateway', '18412'])
        account = SimpleNamespace(user='fresh_customer', check=lambda path: {'userId': 7},
                                  on=lambda port: self.fail('复用了注册会话'))

        class LoginFailed(Exception):
            pass

        def buyer(port, login):
            if (port, login) == (18412, 'fresh_customer'):
                raise LoginFailed
            return account

        with patch.object(probe, 'Client', buyer), patch.object(probe, 'register_user', lambda c: c):
            with self.assertRaises(LoginFailed):
                probe.gateway(args, (), 9, {})

    def test_reject_slow_or_misrouted_notification(self):
        stream = probe.Stream.__new__(probe.Stream)
        stream.inbox = Queue()

        def add():
            stream.inbox.put(('change', {'topics': ['cart']}))

        with patch.object(probe, 'monotonic', side_effect=[1, 1.2, 2, 6.01]):
            self.assertEqual(probe.notify(stream, add, 'cart'), 200)
            with self.assertRaises(AssertionError):
                probe.notify(stream, add, 'cart')
        with self.assertRaises(AssertionError):
            probe.notify(stream, add, 'catalog')

    def test_two_aliases_of_one_jvm_rejected(self):
        for before, during in (((0, 0), (1, 1)), ((0, 0), (0, 0)), ((1, 2), (1, 4))):
            with self.assertRaises(ValueError):
                probe.stream_node(before, during)
        self.assertEqual(probe.stream_node((1, 2), (1, 3)), 1)
        self.assertEqual(probe.stream_node((1, 2), (2, 2)), 0)

    def test_bad_handshake_closes_stream(self):
        reply, connection = StringIO(), StringIO()
        reply.status = 302
        connection.request = lambda *args, **kwargs: None
        connection.getresponse = lambda: reply
        viewer = SimpleNamespace(base='http://127.0.0.1:18212', client=SimpleNamespace(handlers=[]))
        with patch.object(test_events, 'HTTPConnection', return_value=connection):
            with self.assertRaises(AssertionError):
                probe.ProbeStream(viewer, 'catalog')
        self.assertTrue(reply.closed and connection.closed)

    def test_preflight_fails_closed_on_cache_mode(self):
        class UnsafeCluster:
            def on(self, port):
                return self

            def check(self, path):
                if path == '/api/me':
                    return {'userId': 7}
                if path == '/api/admin/cache-metrics':
                    return {'mode': 'tiered'}
                raise RuntimeError('已越过缓存检查')

        output = StringIO()
        with patch.object(probe, 'Client', return_value=UnsafeCluster()), redirect_stdout(output):
            self.assertEqual(probe.main(ARGS), 1)
        result = loads(output.getvalue())
        self.assertEqual((result['phase'], result['error']), ('preflight', 'AssertionError'))

    def test_private_event_visible_to_outsider_or_old_stream_not_closed(self):
        stream = SimpleNamespace(inbox=Queue())
        probe.quiet(stream)
        for frame in (('change', {'topics': ['cart']}), None):
            stream.inbox.put(frame)
            with self.assertRaises(ValueError):
                probe.quiet(stream)
            actual = stream.inbox.get_nowait()
            stream.next_event = lambda timeout: actual
            if actual is None:
                probe.wait_closed(stream)
            else:
                with self.assertRaises(ValueError):
                    probe.wait_closed(stream)

    def test_errors_do_not_expose_details(self):
        output = StringIO()
        with patch.object(probe, 'verify', side_effect=RuntimeError('AUTH=private')), redirect_stdout(output):
            self.assertEqual(probe.main(ARGS), 1)
        self.assertNotIn('private', output.getvalue())
        self.assertFalse(loads(output.getvalue())['passed'])
