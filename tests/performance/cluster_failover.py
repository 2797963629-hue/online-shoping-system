"""Interactive two-node failover probe. Never persists cookies or controls services."""
import argparse
from http.client import HTTPConnection, HTTPException
from http.cookies import CookieError, SimpleCookie
from ipaddress import IPv4Address
import json
import sys
import time


def check_ports(app, peer, gateway, isolated):
    ports = {app, peer, gateway}
    if not isolated or len(ports) != 3 or any(not 1024 <= p <= 65535 or p == 8080 for p in ports):
        raise ValueError


class ProbeFailure(ValueError):
    def __init__(self, phase, status):
        super().__init__(f'phase={phase} status={status}')


def request(port, path, cookie=None, login=False, *, upstreams=None, timeout=6):
    connection = HTTPConnection("127.0.0.1", port, timeout=timeout)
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
            elif upstreams is not None and name.lower() == 'x-gougo-test-upstream':
                upstreams.append(value)
        token = '; '.join(m.OutputString(attrs=[]) for m in jar.values())
        data = response.read()
        return response.status, json.loads(data) if response.status == 200 else {}, token
    finally:
        connection.close()


def barrier(phase):
    print(phase, flush=True)
    try:
        if input() == phase:
            return
    except EOFError:
        pass
    raise ProbeFailure(phase, 'signal')


def final_upstream(headers):
    # A retry chain can list a failed upstream before the one that returned 200.
    header, = headers
    address, port = header.rsplit(',', 1)[-1].strip().rsplit(':', 1)
    if port != '8080':
        raise ValueError
    return IPv4Address(address)


def run(app, peer, gateway, verify_upstreams=False):
    phase = 'setup'

    def read(*args, **kwargs):
        try:
            return request(*args, **kwargs)
        except (ValueError, HTTPException, CookieError, OSError):
            raise ProbeFailure(phase, 'request-error') from None

    def session(port):
        status, profile, token = read(port, '/api/session', login=True)
        if status != 200:
            raise ProbeFailure(phase, status)
        if not token or not isinstance(profile, dict) or type(profile.get('userId')) is not int:
            raise ProbeFailure(phase, 'invalid-session')
        return token, profile['userId']

    cookie, uid = session(app)

    def check(port, expected, **kwargs):
        status, data, _ = read(port, '/api/me', cookie, **kwargs)
        if status != expected:
            raise ProbeFailure(phase, status)
        if expected == 200 and (not isinstance(data, dict) or type(data.get('userId')) is not int
                                or data['userId'] != uid):
            raise ProbeFailure(phase, 'wrong-user')

    def stopped(port):
        try:
            status, _, _ = request(port, '/products/categories')
        except (ConnectionError, HTTPException):
            return
        except (ValueError, CookieError, OSError):
            raise ProbeFailure(phase, 'stop-check-error') from None
        raise ProbeFailure(phase, status)

    def restored(port):
        deadline = time.monotonic() + 20
        check(port, 200)
        if not verify_upstreams:
            # Uninstrumented gateways retain the original passive health check.
            time.sleep(4)
            check(gateway, 200)
            check(gateway, 200)
            return
        seen = set()
        while (remaining := deadline - time.monotonic()) > 0:
            headers = []
            check(gateway, 200, upstreams=headers, timeout=min(6, remaining))
            try:
                seen.add(final_upstream(headers))
            except ValueError:
                raise ProbeFailure(phase, 'invalid-upstream') from None
            remaining = deadline - time.monotonic()
            if remaining < 0:
                break
            if len(seen) == 2:
                return
            time.sleep(min(0.25, remaining))
        raise ProbeFailure(phase, 'upstream-timeout')

    for port in (peer, gateway):
        check(port, 200)
    failover = []
    for node, down in [('app', app), ('peer', peer)]:
        phase = node + '-down'
        barrier(phase)
        stopped(down)
        start = time.monotonic()
        for _ in range(4):
            check(gateway, 200)
        failover.append(round(1000 * (time.monotonic() - start), 2))
        phase = node + '-up'
        barrier(phase)
        restored(down)
    phase = 'sessions-down'
    barrier(phase)
    for port in (app, peer, gateway):
        check(port, 503)
        status = read(port, '/products/categories')[0]
        if status != 200:
            raise ProbeFailure(phase, status)
    phase = 'sessions-up'
    barrier(phase)
    for port in (app, peer, gateway):
        check(port, 401)
    cookie, uid = session(gateway)
    for port in (app, peer):
        check(port, 200)
    print(json.dumps(dict(passed=True, four_reads_after_stop_ms=failover)), flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    for arg in ('port', 'peer', 'gateway'):
        parser.add_argument('--' + arg, type=int, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--verify-upstreams', action='store_true',
                        help='require both upstreams after each restart using the isolated CI gateway')
    args = parser.parse_args(argv)
    try:
        check_ports(args.port, args.peer, args.gateway, args.isolated_test_db)
        run(args.port, args.peer, args.gateway, args.verify_upstreams)
    except ProbeFailure as exc:
        print('Failover probe failed: ' + str(exc), file=sys.stderr)
        return 1
    except (ValueError, HTTPException, KeyError, OSError, EOFError, AttributeError):
        print('Failover probe failed: phase=setup status=invalid-input', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
