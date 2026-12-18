"""GG-029 仅限本地独立实例。看到 stop_requested 和 start_requested 后由操作者停、启隔离 Redis。"""
from dataclasses import dataclass, replace
import json
from pathlib import Path
import shutil
from time import monotonic, sleep
from urllib.parse import urlencode
from uuid import uuid4

import hot_product as hot
from helpers import GOODS, Session, new_user, product, store


METRICS = '/api/admin/cache-metrics'
COUNTERS = set(('pageLimit detailLimit l1Hits l1Misses l1Evictions l1Coalesced l1Entries '
                'l2Hits l2Misses l2Errors dbLoads invalidations').split())
EXPIRE_L1 = 2.2


def snapshot(data):
    if (not isinstance(data, dict) or set(data) != COUNTERS | {'mode'} or data['mode'] != 'tiered'
            or any(type(data[k]) is not int or data[k] < 0 for k in COUNTERS)):
        raise ValueError('缓存指标不符合白名单')
    return data


def access(port, buyer, seller, admin):
    def denied(response, expected):
        status, body = response[:2]
        problem = {'type', 'title', 'status', 'detail', 'instance', 'timestamp', 'error', 'path', 'message'}
        if (status != expected or not isinstance(body, dict) or not set(body) <= problem
                or any(isinstance(v, (dict, list)) for v in body.values())):
            raise ValueError('权限或拒绝响应异常')

    uid = buyer.check('/api/me')['userId']
    aid = admin.check('/api/me')['userId']
    denied(hot.request(port, 'GET', METRICS), 401)
    denied(buyer.send(METRICS), 403)
    denied(seller.send(METRICS), 403)
    admin.client.addheaders = [('X-Expected-User', str(uid))]
    denied(admin.send(METRICS), 403)
    admin.client.addheaders = [('X-Expected-User', str(aid))]
    snapshot(admin.check(METRICS))
    return uid


@dataclass(frozen=True)
class Listing:
    pid: int
    name: str
    category_id: int
    price: float
    stock: int
    visible: bool = True

    def read(self, client, category):
        status, detail = client.send(f'/products/{self.pid}')
        if self.visible:
            expected = dict(productId=self.pid, productName=self.name, categoryId=self.category_id,
                            unitPrice=self.price, stockQty=self.stock)
            if status != 200 or any(detail.get(k) != v for k, v in expected.items()):
                raise ValueError('详情未更新')
        elif status != 404:
            raise ValueError('下架后详情仍可访问')
        path = '/products/page?' + urlencode(dict(keyword=self.name))
        for suffix in ('', '&inStock=1'):
            items = [detail] if self.visible and (not suffix or self.stock > 0) else []
            if client.check(path + suffix) != dict(page=1, pageSize=24, total=len(items), items=items):
                raise ValueError('分页未更新')
        # 专用分类只包含本次商品。换入、下架和重新上架时，分类导航必须同步变化。
        categories = client.check('/products/categories')
        match = [c for c in categories if c['categoryId'] == category['categoryId']]
        active = self.visible and self.category_id == category['categoryId']
        if match != ([category] if active else []):
            raise ValueError('分类未更新')
        return detail


def wait_transition(timeout, before, sample, state):
    deadline = monotonic() + timeout
    while (remaining := deadline - monotonic()) > 0:
        sleep(min(EXPIRE_L1, remaining))
        if monotonic() >= deadline:
            break
        now = sample()  # 读到旧数据或 HTTP 失败时直接终止，不重试掩盖异常。
        if monotonic() > deadline:
            break
        if state == 'down':
            if now['l2Errors'] > before['l2Errors'] and now['dbLoads'] > before['dbLoads']:
                return now
        elif now['l2Hits'] > before['l2Hits']:
            return now
    raise TimeoutError


def emit(**values):
    print(json.dumps(values), flush=True)


def run(args, result):
    result['phase'] = 'access'
    admin, buyer, seller = Session(args.port, 'shop_admin'), new_user(args.port), store(args.port)
    uid = access(args.port, buyer, seller, admin)
    address = buyer.delivery()
    result['phase'] = 'setup'
    label = '演练分类' + uuid4().hex[:10]
    admin.check('/api/admin/categories', dict(name=label))
    pid = product(seller, '缓存演练', 2, 1)
    catalog = seller.check('/api/merchant/catalog')
    category = next(c for c in catalog['categories'] if c['categoryName'] == label)
    name = next(p['productName'] for p in catalog['products'] if p['productId'] == pid)
    path = f'{GOODS}/{pid}'
    current = Listing(pid, name, 20, 2, 1)

    def metrics():
        return snapshot(admin.check(METRICS))

    def sample():
        current.read(buyer, category)
        return metrics()

    def adjust(delta):
        nonlocal current
        seller.check(path + '/stock', dict(requestId=str(uuid4()), delta=delta))
        current = replace(current, stock=current.stock + delta)
        return current.read(buyer, category)

    result['phase'] = 'warm'
    first = sample()
    warm = sample()
    sleep(EXPIRE_L1)
    tiered = sample()
    if warm['l1Hits'] <= first['l1Hits'] or tiered['l2Hits'] <= warm['l2Hits']:
        raise ValueError('未观测到两级命中')
    result.update(l1_hits=warm['l1Hits'] - first['l1Hits'], l2_hits=tiered['l2Hits'] - warm['l2Hits'])

    result['phase'] = 'stock'
    adjust(1)
    adjust(-2)
    item = adjust(3)
    result['phase'] = 'edit'
    seller.check(path, dict(productName=name, categoryId=category['categoryId'],
                            unitPrice=hot.PRICE, editVersion=item['editVersion']), 'PUT')
    current = replace(current, category_id=category['categoryId'], price=hot.PRICE)
    current.read(buyer, category)
    result['phase'] = 'visibility'
    for active in (False, True):
        seller.check(path + '/visibility', dict(active=active), 'PUT')
        current = replace(current, visible=active)
        current.read(buyer, category)
    before = metrics()
    if before['invalidations'] <= first['invalidations']:
        raise ValueError('未记录失效')

    result['phase'] = 'wait_down'
    emit(phase='stop_requested', **before)
    start = monotonic()
    down = wait_transition(args.timeout, before, sample, 'down')
    result.update(detected_ms=round(1000 * (monotonic() - start)),
                  new_errors=down['l2Errors'] - before['l2Errors'],
                  fallback_loads=down['dbLoads'] - before['dbLoads'])
    result['phase'] = 'degraded'
    adjust(-1)
    status, sale = buyer.send('/api/orders', dict(**address, productId=pid, quantity=1,
                               confirmedPrice=current.price, expectedUserId=uid, requestId=str(uuid4())))
    if hot.classify(status, sale, pid, name) != 'success':
        raise ValueError('断线期间下单回执异常')
    current = replace(current, stock=1)
    current.read(buyer, category)
    buyer.pay(sale['groupId'])
    after = sample()
    if after['dbLoads'] <= down['dbLoads'] or after['l2Hits'] != down['l2Hits']:
        raise ValueError('未验证断线期间回源')

    result['phase'] = 'wait_up'
    emit(phase='start_requested', **after)
    start = monotonic()
    recovered = wait_transition(args.timeout, after, sample, 'up')
    result.update(phase='complete', recovered_ms=round(1000 * (monotonic() - start)),
                  recovered_hits=recovered['l2Hits'] - after['l2Hits'],
                  metrics=recovered, paid=1, remaining=current.stock, passed=True)


def options(argv):
    parser = hot.Arguments(allow_abbrev=False, description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--timeout', type=int, default=150, help='分别等待断线与恢复的最长秒数')
    args = parser.parse_args(argv)
    if not (__debug__ and args.isolated_test_db and args.mysql and args.client_config.is_file()
            and 1024 <= args.port <= 65535 and args.port != 8080 and 1 <= args.timeout <= 3600):
        raise ValueError
    return args


def main(argv=None):
    result = dict(phase='arguments', passed=False)
    try:
        args = options(argv)
        result['phase'] = 'database'
        port = int(hot.sql(args, 'SELECT @@port'))
        if not 1024 <= port <= 65535 or port == 3306:
            raise ValueError
        result['phase'] = 'identity'
        hot.verify_instance(args)
        run(args, result)
    except Exception as error:
        # 异常原文可能包含连接信息、标记、身份、路径及响应正文。
        result.update(passed=False, error=type(error).__name__)
    emit(**result)
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
