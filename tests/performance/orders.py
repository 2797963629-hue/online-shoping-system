"""购go 本机补测。仅用于独立测试数据库，会通过 HTTP 新建店铺、账号及 1010 笔订单。"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
from math import ceil
from pathlib import Path
import statistics
import sys
from threading import Barrier
import time
from uuid import uuid4
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "integration"))
from helpers import Session, new_user, product, store


def race(port):
    seller = store(port)
    buyers = [new_user(port) for _ in range(32)]
    addresses = [b.delivery() for b in buyers]
    assert len({b.user for b in buyers}) == 32

    def submit(index, pid, gate):
        payload = dict(**addresses[index], productId=pid, quantity=1, confirmedPrice=1, requestId=str(uuid4()))
        gate.wait(timeout=15)
        return buyers[index].send('/api/orders', payload)

    print("round,product_id,http200,http409,stock,reserve_rows,order_rows", flush=True)
    with ThreadPoolExecutor(max_workers=32) as pool:
        for n in range(1, 11):
            pid = product(seller, '单件测试', 1, 1)
            gate = Barrier(32)
            tasks = [pool.submit(submit, i, pid, gate) for i in range(32)]
            results = [task.result() for task in tasks]
            counts = Counter(status for status, _ in results)
            assert counts == {200: 1, 409: 31}, counts
            assert all('库存不足' in row['detail'] for code, row in results if code == 409)
            winner = next(i for i, r in enumerate(results) if r[0] == 200)
            receipt = results[winner][1]
            buyers[winner].pay(receipt['groupId'])
            remaining = seller.check('/products/' + str(pid))['stockQty']
            logs = seller.check('/api/merchant/stock-logs?productId=' + str(pid))
            reserves = [r for r in logs if r['changeType']=='RESERVE']
            orders = [o for o in seller.check('/api/merchant/orders') if any(i['productId']==pid for i in o['items'])]
            assert len(orders)==len(reserves)==1 and remaining==0
            assert orders[0]['orderId']==reserves[0]['orderId']==receipt['orderId']
            assert orders[0]['quantity']==1 and orders[0]['payStatus']=='PAID' and reserves[0]['delta']==-1
            print(n,pid,counts[200],counts[409],remaining,len(reserves),len(orders),sep=',',flush=True)


def populate(port):
    shop = store(port)
    item = product(shop, '列表测试', 1, 1000)
    buyer = new_user(port)
    address = buyer.delivery()
    for _ in range(1000):
        order = buyer.check('/api/orders', dict(**address, productId=item, quantity=1,
                                                confirmedPrice=1, requestId=str(uuid4())))
        buyer.pay(order['groupId'])
    print("生成 1000 单，复测时使用 --seller", shop.user, flush=True)
    return shop


LIST = '/api/merchant/orders'
PAGE = LIST + '/page'


def measure(shop, paged, count):
    url = shop.base + (PAGE if paged else LIST)

    def read():
        start = time.perf_counter()
        with shop.client.open(url, timeout=30) as response:
            assert response.status == 200 and not response.headers.get('Content-Encoding')
            raw = response.read()
        elapsed = 1000 * (time.perf_counter() - start)
        result = json.loads(raw)
        rows = result['items'] if paged else result
        assert len(rows) == (20 if paged else 1000)
        assert all(r['payStatus'] == 'PAID' and len(r['items']) == 1 for r in rows)
        return len(raw), elapsed

    for _ in range(3):
        read()
    samples = [read() for _ in range(count)]
    assert len({n for n, ms in samples}) == 1
    times = sorted(t for _, t in samples)
    size = samples[0][0]
    print(json.dumps(dict(url=url, bytes=size, samples=count, p50_ms=round(statistics.median(times), 2),
                          p95_ms=round(times[ceil(.95 * count) - 1], 2))), flush=True)
    if paged:
        assert size <= 30000


def compare(shop):
    expected = shop.check(LIST)
    assert len({row['orderId'] for row in expected}) == len(expected) == 1000
    path = PAGE
    for index in range(50):
        page = shop.check(path)
        assert page['items'] == expected[20 * index:20 * (index + 1)], index
        assert page['hasMore'] == (index < 49)
        if page['hasMore']:
            assert page['nextCursor']
            path = PAGE + '?' + urlencode(dict(cursor=page['nextCursor']))
        else:
            assert page['nextCursor'] is None
    print("50 页订单、顺序、金额及全部明细与原接口一致。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True, help='独立测试应用端口')
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--baseline', action='store_true', help='仅测旧全量接口，无分页')
    parser.add_argument('--samples', type=int, default=100)
    parser.add_argument('--seller', help='复用本脚本生成的 1000 单测试店铺登录名')
    race_mode = parser.add_mutually_exclusive_group()
    race_mode.add_argument('--skip-race', action='store_true')
    race_mode.add_argument('--race-only', action='store_true', help='只回归 32 人争抢最后一件，不生成千单')
    args = parser.parse_args()
    if not (args.isolated_test_db and 0 < args.port < 65536 and __debug__ and args.samples > 0):
        parser.error("请指定独立测试实例并传入 --isolated-test-db，勿使用 Python -O。")
    if not args.skip_race:
        race(args.port)
    if args.race_only:
        return
    shop = Session(args.port, args.seller) if args.seller else populate(args.port)
    measure(shop, False, args.samples)
    if not args.baseline:
        measure(shop, True, args.samples)
        compare(shop)


if __name__ == '__main__':
    main()
