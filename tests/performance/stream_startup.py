"""First concurrent storefront handshakes on a disposable loopback instance."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from http.client import HTTPConnection
import json
import re
import sys
from threading import Barrier
from urllib.request import HTTPCookieProcessor, Request

from operations_probe import target
from helpers import new_user


def stack(log):
    # Allow only Java types and positions. Never print arguments, messages or paths.
    pattern = re.compile(
        r'(?:(?:java|jakarta|org|com|cn)\.[a-zA-Z0-9_.$]+(?:Exception|Error)\b|'
        r'at ((?:java\.|org\.springframework\.|org\.apache\.|cn\.edu\.shoppinglab\.)'
        r'[a-zA-Z0-9_.$]+)\(\w+\.java:(\d+)\))')
    matches = {}
    for line in log.splitlines():
        m = pattern.search(line)
        if m:
            key = m[1] + ':' + m[2] if m[1] else m[0]
            matches[key] = None
    return list(matches)[:48]


def open_streams(items, open_one):
    gate = Barrier(len(items), timeout=10)
    with ExitStack() as live:
        def begin(item):
            gate.wait()
            return live.enter_context(open_one(item))
        with ThreadPoolExecutor(len(items)) as workers:
            return list(workers.map(begin, items))


@contextmanager
def handshake(item):
    session, uid = item
    request = Request(session.base + '/api/events?scope=storefront&expectedUserId=' + str(uid))
    for handler in session.client.handlers:
        if isinstance(handler, HTTPCookieProcessor):
            handler.cookiejar.add_cookie_header(request)
    client = HTTPConnection(request.host, timeout=10)
    try:
        client.request('GET', request.selector, headers=dict(request.header_items()))
        with client.getresponse() as response:
            status = response.status
            if status == 200 and (not response.getheader('Content-Type', '').startswith('text/event-stream')
                                  or response.readline(128).strip().replace(b' ', b'') != b'event:ready'):
                status = 0
            yield status
    finally:
        client.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--port', type=int)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--stack', action='store_true')
    args = parser.parse_args()
    if args.stack:
        print('::notice title=Application frames::' + json.dumps(stack(sys.stdin.read())))
        sys.exit(0)
    if args.port is None:
        parser.error('port required')
    target(args.port, args.isolated_test_db)

    def shopper(_):
        session = new_user(args.port)
        return session, session.check('/api/me')['userId']

    with ThreadPoolExecutor(4) as pool:
        accounts = list(pool.map(shopper, range(40)))
    assert len({uid for _, uid in accounts}) == 40
    statuses = Counter(open_streams(accounts, handshake))
    print('::notice title=First connections::' + json.dumps(statuses))
    sys.exit(0 if statuses == {200: 40} else 1)
