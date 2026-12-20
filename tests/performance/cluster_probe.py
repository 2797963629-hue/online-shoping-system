"""GG-034 两个空闲实例和一个可选网关。仅限可丢弃的共同测试库，会创建账号、店铺和商品。"""
import argparse
from contextlib import closing, contextmanager
from copy import copy
from http.cookiejar import CookieJar
import json
from pathlib import Path
import sys
from time import monotonic, sleep
from urllib.request import HTTPRedirectHandler, HTTPCookieProcessor, ProxyHandler, build_opener
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import CART, GOODS, Session, product, register_user
from test_events import Stream


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError


def options(argv):
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--peer', type=int, required=True)
    parser.add_argument('--gateway', type=int)
    parser.add_argument('--isolated-test-db', action='store_true')
    args = parser.parse_args(argv)
    ports = [args.port, args.peer]
    if args.gateway is not None:
        ports.append(args.gateway)
    if (not __debug__ or not args.isolated_test_db or len(set(ports)) != len(ports)
            or any(not 1024 <= p <= 65535 or p in (3306, 6379, 8080) for p in ports)):
        raise ValueError
    return args


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client(Session):
    """复用样例登录和请求逻辑，首次登录前禁用转发，独立保存每个节点的 Cookie 快照。"""

    def bind(self, cookies):
        self.jar = CookieJar()
        for cookie in cookies:
            self.jar.set_cookie(copy(cookie))
        self.client = build_opener(ProxyHandler({}), NoRedirect(), HTTPCookieProcessor(self.jar))

    def send(self, path, body=None, method=None):
        if not hasattr(self, 'jar'):
            self.bind(())
        return super().send(path, body, method)

    def on(self, port):
        peer = copy(self)
        peer.base = f'http://127.0.0.1:{port}'
        peer.bind(self.jar)
        return peer


class ProbeStream(Stream):
    """握手失败也释放连接。Stream 自带 5 秒建连、4 秒握手和 30 秒读超时。"""

    def __init__(self, session, scope):
        try:
            super().__init__(session, scope)
        except Exception:
            if hasattr(self, 'reader'):
                self.close()
            elif hasattr(self, 'http'):
                if hasattr(self, 'response'):
                    self.response.close()
                self.http.close()
            raise


def counts(nodes):
    return tuple(node.check('/api/admin/operations')['activeStreams'] for node in nodes)


def stream_node(before, during):
    delta = tuple(b - a for a, b in zip(before, during, strict=True))
    if delta not in ((1, 0), (0, 1)):
        raise ValueError
    return delta.index(1)


def quiet(*streams):
    # 任何多发、越权、断流或解码失败都不算静默。
    if any(not stream.inbox.empty() for stream in streams):
        raise ValueError


def wait_closed(stream):
    # 即使注销通知丢失，下一次私有流心跳也必须发现会话已失效。
    if stream.next_event(timeout=18) is not None:
        raise ValueError


@contextmanager
def preflight(args):
    admin = Client(args.port, 'shop_admin')
    nodes = (admin, admin.on(args.peer))
    profile = admin.check('/api/me')
    endpoints = (*nodes, admin.on(args.gateway)) if args.gateway else nodes
    for node in endpoints:
        assert node.check('/api/me') == profile
        assert node.check('/api/admin/cache-metrics')['mode'] == 'off'
    before = counts(nodes)
    assert before == (0, 0)
    with closing(ProbeStream(admin, 'admin')):
        assert stream_node(before, counts(nodes)) == 0
        # 保持探针在线，避免其异步关闭恰好抵消随后新增的网关连接。
        yield nodes


def fixture(peer, admin):
    owner = register_user(Client(peer, 'buyer_lin'))
    owner.check('/api/me/shop-applications', dict(shopName='联测店' + uuid4().hex[:8],
                introduction='双节点验收', requestId=str(uuid4())))
    application = owner.check('/api/me/shop')['application']['applicationId']
    admin.check(f'/api/admin/applications/{application}', dict(decision='APPROVED'), 'PUT')
    return owner, product(owner, '联测商品', 3, 5)


def notify(stream, action, topic):
    started = monotonic()
    action()
    stream.expect(topic, timeout=4)
    elapsed = monotonic() - started
    assert elapsed <= 4
    return round(1000 * elapsed, 2)


def check_cart(client, pid):
    item, = client.check(CART)
    assert item['productId'] == pid and item['quantity'] == 1


def cross_node(args, pid, report):
    report['phase'] = 'shared_session'
    buyer = register_user(Client(args.port, 'buyer_lin'))
    peer = buyer.on(args.peer)
    assert buyer.check('/api/me') == peer.check('/api/me')
    outsider = register_user(Client(args.port, 'buyer_lin'))
    assert buyer.check('/api/me')['userId'] != outsider.check('/api/me')['userId']
    report['phase'] = 'private_cart'
    cart = f'{CART}/{pid}'
    with closing(ProbeStream(buyer, 'customer')) as own, closing(ProbeStream(outsider, 'customer')) as other:
        report['cart_ms'] = notify(own, lambda: peer.check(cart, dict(quantity=1)), 'cart')
        check_cart(buyer, pid)
        assert outsider.check(CART) == []
        sleep(0.3)
        quiet(own, other)
        # 反向验证旁观者的流确实在线，未收到事件不能只因为连接已经失效。
        notify(other, lambda: outsider.on(args.peer).check(cart, dict(quantity=1)), 'cart')
        check_cart(outsider, pid)
        sleep(0.3)
        quiet(own, other)
        report['phase'] = 'remote_logout'
        assert peer.send('/api/session', method='DELETE')[0] == 204
        assert buyer.send('/api/me')[0] == 401
        wait_closed(own)
        quiet(other)
        assert outsider.check('/api/me')
        report['phase'] = 'account_rotation'
        old_id = outsider.check('/api/me')['userId']
        switched = register_user(outsider.on(args.peer))
        assert outsider.send('/api/me')[0] == 401
        wait_closed(other)
        assert switched.on(args.port).check('/api/me')['userId'] != old_id
        assert switched.on(args.port).check(CART) == []


def gateway(args, nodes, pid, report):
    report['phase'] = 'gateway'
    registered = register_user(Client(args.port, 'buyer_lin'))
    identity = registered.check('/api/me')
    client = Client(args.gateway, registered.user)
    assert client.check('/api/me') == identity
    for port in (args.port, args.peer):
        assert client.on(port).check('/api/me') == identity
    before = counts(nodes)
    with closing(ProbeStream(client, 'customer')) as stream:
        # 不假设代理轮询次序。找到长连接所在的进程后，直接向另一进程发写请求。
        index = stream_node(before, counts(nodes))
        peer = client.on((args.peer, args.port)[index])
        report['gateway_ms'] = notify(stream, lambda: peer.check(f'{CART}/{pid}', dict(quantity=1)), 'cart')
        check_cart(client, pid)
        assert client.send('/api/session', method='DELETE')[0] == 204
        wait_closed(stream)
        assert peer.send('/api/me')[0] == 401


def catalog(args, owner, pid, report):
    report['phase'] = 'stock'
    viewer = owner.on(args.port)
    item = f'{GOODS}/{pid}'
    detail = f'/products/{pid}'
    assert viewer.check(detail)['stockQty'] == 5
    with closing(ProbeStream(viewer, 'catalog')) as stream:
        def restock():
            owner.check(item + '/stock', dict(requestId=str(uuid4()), delta=2))

        report['stock_ms'] = notify(stream, restock, 'catalog')
        assert viewer.check(detail)['stockQty'] == 7
        report['phase'] = 'visibility'
        report['hide_ms'] = notify(stream, lambda: owner.check(
            item + '/visibility', dict(active=False), 'PUT'), 'catalog')
        assert viewer.send(detail)[0] == 404
        sleep(0.3)
        quiet(stream)


def verify(args, report):
    report['phase'] = 'preflight'
    with preflight(args) as nodes:
        report['phase'] = 'fixture'
        owner, pid = fixture(args.peer, nodes[0])
        cross_node(args, pid, report)
        if args.gateway:
            gateway(args, nodes, pid, report)
        catalog(args, owner, pid, report)


def main(argv=None):
    report = dict(phase='options', passed=False)
    try:
        verify(options(argv), report)
    except Exception as error:
        # 登录信息、请求正文、订单及异常详情不进入输出。
        report['error'] = type(error).__name__
    else:
        report.update(phase='complete', passed=True)
    print(json.dumps(report))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
