"""GG-049, standalone read-only observer for a disposable private storefront.

Run on the load host as a temporary unprivileged user. Give the first JSON
line's loopback URL to a separate sandboxed Chromium with an empty profile
and loopback-only networking. After ready and after each of the next two
observations, the external controller restocks the unique product by one.
Record API start/end with time.time_ns()/1e6 on this same host. The browser
timestamps are Unix milliseconds. Two animation callbacks are a rendering
proxy, not a measurement of physical display latency or sustained capacity.
"""
import argparse
from contextlib import closing
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address, IPv4Network
import json
import math
import re
import secrets
from threading import Event, Lock, Thread


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError


def options(argv):
    parser = Arguments(description=__doc__, allow_abbrev=False)
    parser.add_argument('--app-host', required=True)
    parser.add_argument('--port', type=int, choices=(18211,), default=18211)
    parser.add_argument('--keyword', required=True)
    parser.add_argument('--product-id', type=int, required=True)
    parser.add_argument('--initial-stock', type=int, default=1)
    parser.add_argument('--timeout', type=int, default=90)
    args = parser.parse_args(argv)
    address = IPv4Address(args.app_host)
    networks = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')
    if (str(address) != args.app_host or not any(address in IPv4Network(n) for n in networks)
            or not re.fullmatch('[a-zA-Z0-9]{1,40}', args.keyword)
            or not 0 < args.product_id < 2**53 or not 1 <= args.initial_stock <= 2**31-4
            or not 1 <= args.timeout <= 180):
        raise ValueError
    return args


def route(path, args):
    if path == '/shop.html?keyword=' + args.keyword:
        return 'shop'
    page = '/products/page?keyword=' + args.keyword + '&pageSize=24&sort=stock&page=1'
    if path in (page, page + '&includeCategories=true',
                page.replace('&page=1', '&includeCategories=true&page=1')):
        return 'page'
    if path == '/api/events?scope=catalog':
        return 'events'
    if path == '/api/me':
        return 'me'
    if path == '/products/categories':
        return 'categories'
    if re.fullmatch(r'/assets/(?:js/(?:common/ui|customer/product-catalog)\.js|'
                    r'css/(?:common|catalog|product)\.css|images/brand/(?:(?:bag|icons|flourish)\.svg|'
                    r'(?:home-hero|product-sprite)\.jpg))(?:\?v=[0-9]+)?', path):
        return 'asset'
    raise ValueError


class Observation:
    """Require one SSE connection, three distinct changes and the real page stock."""
    def __init__(self, args, emit):
        self.args = args
        self.emit = emit
        self.lock = Lock()
        self.done = Event()
        self.ready = Event()
        self.changed = self.refreshed = self.passed = False
        self.tail = b''
        self.quantity = None
        self.expected = args.initial_stock
        self.last = 0
        self.error = None

    def fail(self, stage):
        with self.lock:
            if not self.done.is_set():
                self.error = stage
                self.done.set()

    def events(self, chunk):
        with self.lock:
            blocks = re.split(rb'\r?\n\r?\n', self.tail + chunk)
            self.tail = blocks.pop()
            if len(self.tail) > 65536:
                raise ValueError
            for block in blocks:
                fields = {}
                for line in block.splitlines():
                    key, _, value = line.partition(b':')
                    if key:
                        fields[key] = value.strip()
                event = fields.get(b'event')
                if event == b'ready':
                    if self.ready.is_set():
                        raise ValueError
                    self.ready.set()
                elif event == b'change':
                    update = json.loads(fields[b'data'])
                    if not self.ready.is_set() or update['topics'] != ['catalog']:
                        raise ValueError
                    ids = update.get('stockIds')
                    if 'stockIds' in update and (not isinstance(ids, list) or not 1 <= len(ids) <= 64
                            or any(type(i) is not int or not 0 < i < 2**53 for i in ids)):
                        raise ValueError
                    if ids is None or self.args.product_id in ids:
                        self.changed = True

    def page(self, data, after_change=None):
        item, = data['items']
        if (data['page'] != 1 or data['total'] != 1 or data['pageSize'] != 24
                or type(item['productId']) is not int or item['productId'] != self.args.product_id
                or type(item['stockQty']) is not int):
            raise ValueError
        with self.lock:
            self.quantity = item['stockQty']
            self.refreshed = self.changed if after_change is None else after_change and self.changed

    def record(self, row):
        with self.lock:
            keys = ('dom_ms', 'raf1_ms', 'raf2_ms')
            if (self.done.is_set() or set(row) != {'stock', *keys} or type(row['stock']) is not int
                    or not self.ready.is_set() or (self.last and not self.refreshed)
                    or not self.quantity == self.expected == row['stock']
                    or any(type(row[k]) not in (int, float) or not math.isfinite(row[k]) for k in keys)
                    or not self.last < row['dom_ms'] <= row['raf1_ms'] < row['raf2_ms']):
                raise ValueError
            self.emit(dict(phase='observed' if self.last else 'ready', **row))
            self.last = row['raf2_ms']
            self.quantity = None
            self.changed = self.refreshed = False
            self.expected += 1
            if self.expected == self.args.initial_stock + 4:
                self.passed = True
                self.done.set()


def script(args, token):
    return r"""
(() => {
    const now = () => performance.timeOrigin + performance.now();
    let last = 0;
    function read() {
        const photo = document.querySelector('#results .photo[data-product="__ID__"]');
        const card = photo?.closest('article.product-card');
        const label = card?.querySelector('.stock');
        const button = card?.querySelector('[data-buy-id]');
        if (!label || button?.dataset.buyId !== '__ID__' || document.visibilityState !== 'visible') return;
        const qty = Number(button.dataset.stock);
        const text = qty === 1 ? '仅剩 1 件' : '库存 ' + qty + ' 件';
        if (!Number.isSafeInteger(qty) || qty < 1 || label.textContent !== text) return;
        const box = label.getBoundingClientRect(), style = getComputedStyle(label);
        if (style.visibility !== 'visible' || Number(style.opacity) === 0 ||
            !box.width || !box.height || box.top < 0 || box.left < 0 ||
            box.bottom > innerHeight || box.right > innerWidth) return;
        return qty;
    }
    function inspect() {
        const stock = read();
        if (!stock || stock === last) return;
        last = stock;
        const dom_ms = now();
        requestAnimationFrame(() => {
            if (stock !== read()) return;
            const raf1_ms = now();
            requestAnimationFrame(() => {
                if (stock !== read()) return;
                const raf2_ms = now();
                fetch('/_observe/__TOKEN__', {method:'POST',credentials:'omit',
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({stock,dom_ms,raf1_ms,raf2_ms})});
            });
        });
    }
    new MutationObserver(inspect).observe(document.getElementById('results'),
        {subtree:true,childList:true,characterData:true,attributes:true});
    inspect();
})();
""".replace('__ID__', str(args.product_id)).replace('__TOKEN__', token)


class Handler(BaseHTTPRequestHandler):
    """Fixed-origin public GETs only. Never forward browser headers or server cookies."""
    timeout = 10

    def log_message(self, *args):
        pass

    def local(self):
        return (self.headers.get_all('Host') == ['127.0.0.1:' + str(self.server.server_port)]
                and self.headers.get('Sec-Fetch-Site', 'none') in ('none', 'same-origin'))

    def reply(self, code, body=b'', mime='application/json'):
        self.send_response(code)
        self.send_header('Content-Type', mime)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'same-origin')
        self.send_header('Connection', 'close')
        if body is not None:
            self.send_header('Content-Length', str(len(body)))
        if mime.startswith('text/html'):
            self.send_header('Content-Security-Policy',
                             "default-src 'none'; script-src 'self' 'nonce-" + self.server.token
                             + "'; connect-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; "
                               "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_POST(self):
        if (not self.local() or self.path != '/_observe/' + self.server.token
                or self.headers.get('Origin') != 'http://' + self.headers['Host']
                or self.headers.get('Content-Type') != 'application/json'
                or 'Transfer-Encoding' in self.headers):
            return self.reply(403)
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 0 < size <= 512:
                raise ValueError
            row = json.loads(self.rfile.read(size))
            # A fast first page can finish while EventSource is still opening.
            if not self.server.obs.ready.wait(5):
                raise ValueError
            self.server.obs.record(row)
        except Exception:
            self.server.obs.fail('telemetry')
            return self.reply(400)
        self.reply(204)

    def stream(self, response):
        if response.getheader('Content-Type', '').split(';')[0].lower() != 'text/event-stream':
            raise ValueError
        self.reply(200, None, 'text/event-stream')
        obs = self.server.obs
        while not obs.done.is_set():
            chunk = response.read1(8192)
            if not chunk:
                obs.fail('disconnected')
                return
            obs.events(chunk)
            self.wfile.write(chunk)
            self.wfile.flush()

    def do_GET(self):
        obs = self.server.obs
        args = obs.args
        if not self.local() or obs.done.is_set():
            return self.reply(403)
        try:
            name = route(self.path, args)
        except ValueError:
            return self.reply(404)
        try:
            timeout = args.timeout if name == 'events' else 10
            with closing(HTTPConnection(args.app_host, args.port, timeout=timeout)) as client:
                after_change = obs.changed
                client.request('GET', self.path, headers={'Accept': 'text/event-stream' if name == 'events' else '*/*'})
                response = client.getresponse()
                if name == 'me' and response.status == 401:
                    return self.reply(401)
                if name == 'me' or response.status != 200:
                    raise ValueError
                if name == 'events':
                    return self.stream(response)
                body = response.read(4 * 1024 * 1024)
                if not body or len(body) >= 4 * 1024 * 1024:
                    raise ValueError
                mime = 'application/json'
                if name == 'page':
                    obs.page(json.loads(body), after_change)
                elif name == 'shop':
                    mime = 'text/html; charset=utf-8'
                    if (body.count(b'</body>') != 1 or b'/assets/js/common/ui.js' not in body
                            or b'/assets/js/customer/product-catalog.js' not in body):
                        raise ValueError
                    extra = f'<script nonce="{self.server.token}">{script(args, self.server.token)}</script>'
                    body = body.replace(b'</body>', extra.encode('utf-8') + b'</body>')
                elif name == 'asset':
                    mime = {'js': 'text/javascript; charset=utf-8', 'css': 'text/css; charset=utf-8',
                            'jpg': 'image/jpeg', 'svg': 'image/svg+xml'}[self.path.split('?')[0].rsplit('.', 1)[1]]
                self.reply(200, body, mime)
        except Exception:
            obs.fail(name)
            if name != 'events':
                self.reply(502)


def emit(row):
    print(json.dumps(row, allow_nan=False), flush=True)


def main(argv=None):
    try:
        args = options(argv)
    except ValueError:
        emit(dict(phase='complete', passed=False, error='arguments'))
        return 1
    obs = Observation(args, emit)
    try:
        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            server.obs = obs
            server.token = secrets.token_hex(24)
            thread = Thread(target=server.serve_forever, args=(0.1,), daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}/shop.html?keyword={args.keyword}'
                emit(dict(phase='listen', url=url))
                if not obs.done.wait(args.timeout):
                    obs.fail('timeout')
            finally:
                server.shutdown()
                thread.join()
    except (OSError, RuntimeError):
        obs.fail('listen')
    if not obs.passed:
        emit(dict(phase='complete', passed=False, error=obs.error))
        return 1
    emit(dict(phase='complete', passed=True))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
