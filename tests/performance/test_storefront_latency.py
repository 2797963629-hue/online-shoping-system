"""Offline checks. No browser, service, loopback listener or database needed."""
from contextlib import redirect_stdout
from io import BytesIO, StringIO
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import storefront_latency as probe


ARGS = ['--app-host', '172.20.0.4', '--port', '18211', '--keyword', 'qa049abc',
        '--product-id', '123', '--initial-stock', '1', '--timeout', '90']
SHOP = '/shop.html?keyword=qa049abc'
PAGE = '/products/page?keyword=qa049abc&pageSize=24&sort=stock&page=1'
EVENTS = '/api/events?scope=catalog'
READY = b'event:ready\ndata:{}\n\n'
CHANGE = b'event: change\r\ndata: {"topics":["catalog"],"stockIds":[123]}\r\n\r\n'


def page(stock):
    return dict(page=1, pageSize=24, total=1, items=[dict(productId=123, stockQty=stock)])


def frame(stock):
    time = 1000 * stock
    return dict(stock=stock, dom_ms=time, raf1_ms=time+10, raf2_ms=time+27)


class Observer(unittest.TestCase):
    def setUp(self):
        self.rows = []
        self.args = probe.options(ARGS)
        self.obs = probe.Observation(self.args, self.rows.append)

    def test_rejects_non_private_or_ambiguous_destinations_before_listening(self):
        for key, value in (('--app-host', '127.0.0.1'), ('--app-host', '172.32.0.1'),
                           ('--app-host', '8.8.8.8'), ('--app-host', '10.0.00.1'),
                           ('--app-host', 'http://10.1.2.3'), ('--port', '8080'),
                           ('--product-id', '0'), ('--product-id', str(2**53)),
                           ('--initial-stock', '0'), ('--keyword', 'a&b'), ('--timeout', '-1')):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                probe.options([*ARGS, key, value])

    def test_read_only_allowlist_matches_shop_and_stock_only_refresh(self):
        for path in (SHOP, PAGE, PAGE+'&includeCategories=true', EVENTS, '/api/me', '/products/categories',
                     '/assets/js/common/ui.js?v=202612211602',
                     '/assets/js/customer/product-catalog.js?v=202612211602',
                     '/assets/images/brand/home-hero.jpg?v=202612211602'):
            self.assertTrue(probe.route(path, self.args))
        for path in (PAGE+'&keyword=other', PAGE.replace('page=1', 'page=2'), '/api/merchant/products',
                     '/api/events?scope=customer', '/assets/js/../../api/session', '/assets/js/%2fsecret',
                     'http://10.0.0.7/api/me', '//8.8.8.8/api/me', '/api/me?secret', '/api/me/cart'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                probe.route(path, self.args)

    def test_real_page_and_matching_catalog_event_are_required_for_each_of_three_changes(self):
        self.obs.events(READY[:7])
        self.obs.events(READY[7:] + b':keepalive\n\n')
        for qty in range(1, 5):
            if qty > 1:
                self.obs.events(CHANGE[:11])
                self.obs.events(CHANGE[11:])
            self.obs.page(page(qty))
            self.obs.record(frame(qty))
        self.assertEqual(self.rows, [dict(phase='ready' if i == 1 else 'observed', **frame(i))
                                     for i in range(1, 5)])
        self.assertTrue(self.obs.done.is_set())
        self.assertTrue(self.obs.passed)

    def test_unrelated_event_or_missing_page_never_credits_a_visible_update(self):
        self.obs.events(READY)
        self.obs.page(page(1))
        self.obs.record(frame(1))
        self.obs.events(CHANGE.replace(b'123', b'321'))
        self.obs.page(page(2))
        with self.assertRaises(ValueError):
            self.obs.record(frame(2))
        self.obs.events(CHANGE)
        with self.assertRaises(ValueError):
            self.obs.record(frame(3))
        self.assertEqual(len(self.rows), 1)

    def test_late_notification_does_not_credit_a_page_read_before_the_event(self):
        self.obs.events(READY)
        self.obs.page(page(1))
        self.obs.record(frame(1))
        self.obs.page(page(2))
        self.obs.events(CHANGE)
        with self.assertRaises(ValueError):
            self.obs.record(frame(2))
        self.obs.page(page(2))
        self.obs.record(frame(2))
        self.assertEqual(self.rows[-1]['stock'], 2)

    def test_broken_or_duplicate_stream_does_not_credit_samples(self):
        self.obs.events(READY)
        for invalid in (READY, CHANGE.replace(b'[123]', b'[123,true]'),
                        CHANGE.replace(b'[123]', b'[]'), CHANGE.replace(b'catalog', b'orders')):
            with self.subTest(frame=invalid), self.assertRaises(ValueError):
                self.obs.events(invalid)

    def test_missing_stream_wrong_product_and_nonmonotonic_timing_cannot_pass(self):
        self.obs.page(page(1))
        with self.assertRaises(ValueError):
            self.obs.record(frame(1))
        self.obs.events(READY)
        for bad in (dict(page(1), total=2), dict(page(1), items=[]), dict(page(1), page=2),
                    dict(page(1), items=[dict(productId=121, stockQty=1)]), page(True)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.obs.page(bad)
        for bad in (dict(dom_ms=1100), dict(raf2_ms=1010), dict(raf1_ms=True), dict(stock=True),
                    dict(raf2_ms=float('inf')), dict(secret='sensitive')):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.obs.record(dict(frame(1), **bad))
        self.assertEqual(self.rows, [])

    def test_browser_script_reads_the_visible_card_and_waits_for_two_frames(self):
        # Exercise the browser-side observer against a minimal, in-memory DOM.
        script = probe.script(self.args, 'testnonce')
        harness = r"""
const frames = [], samples = [];
let observe, stock = 1, now = 0;
globalThis.performance = {timeOrigin:1000,now:()=>now};
globalThis.requestAnimationFrame = callback => frames.push(callback);
globalThis.fetch = (url,{body}) => {
    require('node:assert/strict').equal(url,'/_observe/testnonce');
    samples.push(JSON.parse(body)); return Promise.resolve({ok:true});
};
globalThis.MutationObserver = class {
    constructor(fn){ observe=fn; } observe(){}
};
globalThis.innerWidth = 1440;
globalThis.innerHeight = 1200;
globalThis.getComputedStyle = ()=>({visibility:'visible',opacity:'1',display:'inline'});
const card = {
    querySelector(selector){
        if(selector==='.stock') return {textContent:stock===1?'仅剩 1 件':'库存 '+stock+' 件',
            getBoundingClientRect:()=>({top:300,left:50,bottom:318,right:125,width:75,height:18})};
        if(selector==='[data-buy-id]') return {dataset:{buyId:'123',stock:String(stock)}};
    }
};
globalThis.document = {visibilityState:'visible',getElementById:()=>({}),
    querySelector(selector){if(selector==='#results .photo[data-product="123"]')
        return {closest:()=>card};}
};
"""
        checks = """
const assert = require('node:assert/strict');
assert.equal(samples.length,0);
now=10;frames.shift()();assert.equal(samples.length,0);
now=27;frames.shift()();assert.equal(samples.length,1);
observe();assert.equal(frames.length,0);
now=1000;stock=2;observe();
now=1010;frames.shift()();assert.equal(samples.length,1);
now=1027;frames.shift()();
console.log(JSON.stringify(samples));
"""
        result = subprocess.run(['node', '-'], input=harness+script+checks, capture_output=True,
                                encoding='utf-8', timeout=5)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), [frame(1), frame(2)])


class Proxy(unittest.TestCase):
    def setUp(self):
        self.rows = []
        self.obs = probe.Observation(probe.options(ARGS), self.rows.append)
        self.server = SimpleNamespace(obs=self.obs, token='testnonce', server_port=12345)

    def http(self, path, *, method='GET', body=b'', host='127.0.0.1:12345', origin='http://127.0.0.1:12345'):
        message = (f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\n'
                   f'Content-Type: application/json\r\nContent-Length: {len(body)}\r\n'
                   'Cookie: sensitive\r\nAuthorization: sensitive\r\n\r\n').encode()+body
        response = bytearray()
        socket = SimpleNamespace(makefile=lambda *_: BytesIO(message), sendall=response.extend, settimeout=lambda _: None)
        probe.Handler(socket, ('127.0.0.1', 5555), self.server)
        head, data = response.split(b'\r\n\r\n', 1)
        return int(head.split()[1]), bytes(head), bytes(data)

    def test_uses_the_actual_shop_assets_and_forwards_only_read_requests_without_credentials(self):
        shop = Path(__file__).resolve().parents[2] / 'src/main/resources/static/shop.html'
        document = shop.read_bytes()
        with patch.object(probe, 'HTTPConnection') as client:
            conn = client.return_value
            reply = conn.getresponse.return_value
            reply.status = 200
            reply.read.return_value = document
            code, head, data = self.http(SHOP)
            self.assertEqual(code, 200)
            self.assertEqual(client.call_args.args[:2], ('172.20.0.4', 18211))
            self.assertEqual(conn.request.call_args.args[:2], ('GET', SHOP))
            self.assertNotIn('sensitive', str(conn.request.call_args))
            self.assertIn(b"connect-src 'self'", head)
            self.assertIn(b'Referrer-Policy: same-origin', head)
            self.assertIn(b'/assets/js/customer/product-catalog.js', data)
            self.assertIn(b'/_observe/testnonce', data)
            for route in ('/assets/js/common/ui.js?v=202612211602',
                          '/assets/js/customer/product-catalog.js?v=202612211602'):
                reply.read.return_value = b'original script'
                self.assertEqual(self.http(route)[2], b'original script')
            reply.status = 401
            reply.read.return_value = b'sensitive'
            code, head, data = self.http('/api/me')
            self.assertEqual(code, 401)
            self.assertNotIn(b'sensitive', head + data)

    def test_rejects_redirects_and_never_proxies_writes_or_cross_origin_requests(self):
        with patch.object(probe, 'HTTPConnection') as client:
            for path, options in (('/api/merchant/products/123/stock', dict(method='POST')),
                                  ('/_observe/no', dict(method='POST')), (SHOP, dict(host='other')),
                                  ('/_observe/testnonce', dict(method='POST', origin='http://example.org')),
                                  ('http://example.org/shop.html', {}), ('/api/session', {})):
                self.assertGreaterEqual(self.http(path, **options)[0], 400)
            client.assert_not_called()
            client.return_value.getresponse.return_value.status = 302
            status, head, _ = self.http(SHOP)
            self.assertGreaterEqual(status, 400)
            self.assertNotIn(b'Location:', head)
            self.assertEqual(client.call_count, 1)
            self.assertTrue(self.obs.done.is_set())
            self.assertFalse(self.obs.passed)

    def test_stream_is_forwarded_incrementally_and_disconnect_fails_without_reconnect(self):
        with patch.object(probe, 'HTTPConnection') as client:
            reply = client.return_value.getresponse.return_value
            reply.status = 200
            reply.getheader.return_value = 'text/event-stream;charset=UTF-8'
            reply.read1.side_effect = [READY[:7], READY[7:], CHANGE, b'']
            status, head, body = self.http(EVENTS)
            self.assertEqual(status, 200)
            self.assertIn(b'text/event-stream', head)
            self.assertEqual(body, READY+CHANGE)
            self.assertTrue(self.obs.ready.is_set() and self.obs.changed and self.obs.done.is_set())
            self.assertFalse(self.obs.passed)
            self.assertEqual(client.call_count, 1)

    def test_accepts_only_local_telemetry_after_the_expected_page(self):
        self.obs.events(READY)
        with patch.object(probe, 'HTTPConnection') as client:
            reply = client.return_value.getresponse.return_value
            reply.status = 200
            reply.read.return_value = json.dumps(page(1)).encode()
            self.assertEqual(self.http(PAGE)[0], 200)
            body = json.dumps(frame(1)).encode()
            self.assertEqual(self.http('/_observe/testnonce', method='POST', body=body)[0], 204)
            self.assertEqual(client.call_count, 1)
        self.assertEqual(self.rows, [dict(phase='ready', **frame(1))])

    def test_standalone_command_binds_only_loopback_and_times_out_without_opening_a_browser(self):
        output = StringIO()
        with patch.object(probe, 'ThreadingHTTPServer') as listener, \
                patch.object(probe.Event, 'wait', return_value=False), \
                patch.object(probe, 'Thread'), redirect_stdout(output):
            server = listener.return_value.__enter__.return_value
            server.server_port = 12345
            self.assertEqual(probe.main(ARGS), 1)
            self.assertEqual(listener.call_args.args[0], ('127.0.0.1', 0))
        launch, failure = map(json.loads, output.getvalue().splitlines())
        self.assertEqual(launch['url'], 'http://127.0.0.1:12345'+SHOP)
        self.assertEqual(launch['phase'], 'listen')
        self.assertEqual(failure, dict(phase='complete', passed=False, error='timeout'))
        self.assertNotIn('172.20.0.4', output.getvalue())

    def test_telemetry_waits_for_stream_start_when_initial_page_finishes_first(self):
        self.obs.page(page(1))
        body = json.dumps(frame(1)).encode()
        with patch.object(probe.Event, 'wait', side_effect=lambda *_: self.obs.events(READY) or True):
            self.assertEqual(self.http('/_observe/testnonce', method='POST', body=body)[0], 204)
        self.assertEqual(self.rows, [dict(phase='ready', **frame(1))])


if __name__ == '__main__':
    unittest.main()
