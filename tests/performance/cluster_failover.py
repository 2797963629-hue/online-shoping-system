"""Interactive two-node failover probe. Never persists cookies or controls services."""
import argparse
from http.client import HTTPConnection, HTTPException
from http.cookies import SimpleCookie
import json
import sys
import time


def check_ports(app, peer, gateway, isolated):
    ports = {app, peer, gateway}
    if not isolated or len(ports) != 3 or any(not 1024 <= p <= 65535 or p == 8080 for p in ports):
        raise ValueError


def request(port, path, cookie=None, login=False):
    connection = HTTPConnection("127.0.0.1", port, timeout=6)
    try:
        headers = {"Cookie": cookie} if cookie else {}
        body = None
        if login:
            body = json.dumps(dict(loginName='buyer_lin', password='ShopLab2026!'))
            headers['Content-Type'] = 'application/json'
        connection.request("POST" if login else "GET", path, body, headers)
        response = connection.getresponse()
        jar = SimpleCookie()
        for name, value in response.getheaders():
            if name.lower() == 'set-cookie':
                jar.load(value)
        token = '; '.join(m.OutputString(attrs=[]) for m in jar.values())
        data = response.read()
        return response.status, json.loads(data) if response.status == 200 else {}, token
    finally:
        connection.close()


def barrier(phase):
    print(phase, flush=True)
    if input() != phase:
        raise ValueError


def run(app, peer, gateway):
    def session(port):
        status, profile, token = request(port, '/api/session', login=True)
        if status != 200 or not token or type(profile.get('userId')) is not int:
            raise ValueError
        return token, profile['userId']

    cookie, uid = session(app)

    def check(port, expected):
        status, data, _ = request(port, '/api/me', cookie)
        if status != expected or (expected == 200 and data.get('userId') != uid):
            raise ValueError

    def stopped(port):
        try:
            request(port, '/products/categories')
        except (ConnectionError, HTTPException):
            return
        raise ValueError

    for port in (peer, gateway):
        check(port, 200)
    failover = []
    for node, down in [('app', app), ('peer', peer)]:
        barrier(node + '-down')
        stopped(down)
        start = time.monotonic()
        for _ in range(4):
            check(gateway, 200)
        failover.append(round(1000 * (time.monotonic() - start), 2))
        barrier(node + '-up')
        check(down, 200)
        # Let the upstream's passive health timeout expire before the other node exits.
        time.sleep(4)
        check(gateway, 200)
        check(gateway, 200)
    barrier('sessions-down')
    for port in (app, peer, gateway):
        check(port, 503)
        if request(port, '/products/categories')[0] != 200:
            raise ValueError
    barrier('sessions-up')
    for port in (app, peer, gateway):
        check(port, 401)
    cookie, uid = session(gateway)
    for port in (app, peer):
        check(port, 200)
    print(json.dumps(dict(passed=True, four_reads_after_stop_ms=failover)), flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('port', 'peer', 'gateway'):
        parser.add_argument('--' + arg, type=int, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    args = parser.parse_args()
    try:
        check_ports(args.port, args.peer, args.gateway, args.isolated_test_db)
        run(args.port, args.peer, args.gateway)
    except (ValueError, HTTPException, KeyError, OSError, EOFError, AttributeError) as exc:
        sys.exit('Failover probe failed: ' + type(exc).__name__)
