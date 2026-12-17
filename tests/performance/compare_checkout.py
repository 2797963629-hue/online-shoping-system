"""用两个版本连接同一个一次性测试库，按 AB/BA 交替测量首次结算、同号重试与并发。"""
import argparse
from collections import Counter
import json
from math import ceil
from pathlib import Path
import shutil
from statistics import median
from time import perf_counter
from uuid import uuid4

from checkout_cost import CART, CHECKOUT, new_user, product, snapshot, store
from helpers import Session, parallel


def delta(before, after):
    statements = 0
    counters = {}
    for key, (total, name) in after.items():
        change = total - before.get(key, (0, ''))[0]
        if name == 'counter':
            counters[key.lower()] = change
        else:
            statements += change
    assert statements > 0 and len(counters) == 2, "缺少 Performance Schema 计数"
    return dict(sql=statements, waits=counters['innodb_row_lock_waits'],
                wait_ms=counters['innodb_row_lock_time'])


def prepare(customer, items):
    address = customer.delivery()
    for line in items:
        customer.check(f"{CART}/{line['productId']}", dict(quantity=1))
    return dict(**address, requestId=str(uuid4()), items=items)


def submit(customer, data):
    start = perf_counter()
    receipt = customer.check(CHECKOUT, data)
    ms = 1000 * (perf_counter() - start)
    assert receipt['totalAmount'] == len(data['items']) and len(receipt['orders']) == 1
    assert len(receipt['orders'][0]['items']) == len(data['items'])
    return receipt, ms


def record(samples, mode, before, after, ms):
    samples[mode].append(dict(ms=ms, **delta(before, after)))


def run_pair(args, customers, items, samples):
    buyer, other = customers
    data = prepare(buyer, items)
    if 'parallel' in samples:
        # 使用两个顾客和不同请求号，竞争同一批商品。计时不含准备购物车。
        second = prepare(other, items[::-1])
        before = snapshot(args)
        start = perf_counter()
        a, b = parallel(lambda: submit(buyer, data), lambda: submit(other, second))
        ms = (perf_counter() - start) * 1000
        record(samples, 'parallel', before, snapshot(args), ms)
        assert a[0]['groupId'] != b[0]['groupId']
        buyer.pay(a[0]['groupId'])
        other.pay(b[0]['groupId'])
        return
    before = snapshot(args)
    first, ms = submit(buyer, data)
    middle = snapshot(args)
    record(samples, 'first', before, middle, ms)
    retry, ms = submit(buyer, data)
    record(samples, 'retry', middle, snapshot(args), ms)
    assert retry == first and buyer.check(CART) == []
    buyer.pay(first['groupId'])


def report(label, size, samples):
    for mode, rows in samples.items():
        times = sorted(x['ms'] for x in rows)
        summary = dict(version=label, size=size, mode=mode, n=len(rows),
                       p50_ms=round(median(times), 2), p95_ms=round(times[ceil(.95 * len(times)) - 1], 2),
                       sql=dict(Counter(x['sql'] for x in rows)),
                       waits=sum(x['waits'] for x in rows), wait_ms=sum(x['wait_ms'] for x in rows),
                       samples_ms=[round(x['ms'], 2) for x in rows])
        print(json.dumps(summary), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--old-port', type=int, required=True)
    parser.add_argument('--new-port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--samples', type=int, default=40)
    parser.add_argument('--large-samples', type=int, default=10)
    args = parser.parse_args()
    ports = [args.old_port, args.new_port]
    if not (args.isolated_test_db and __debug__ and args.mysql and args.client_config.is_file()
            and len(set(ports)) == 2 and all(0 < p < 65536 for p in ports)
            and 0 < args.samples <= 1000 and 0 < args.large_samples <= 1000):
        parser.error('请确认两个应用版本均使用同一个独立测试库、MySQL 客户端配置与采样数正确')
    snapshot(args)
    seller = store(ports[0])
    customers = [new_user(ports[0]), new_user(ports[0])]
    buyers = [customers, [Session(ports[1], c.user) for c in customers]]
    stock = 8 * (args.samples + 3) + 2 * (args.large_samples + 1)
    items = [dict(productId=product(seller, '交替结算', 1, stock), quantity=1, confirmedPrice=1)
             for _ in range(100)]
    for size, concurrent in [(1, False), (10, False), (100, False), (10, True)]:
        modes = ['parallel'] if concurrent else ['first', 'retry']
        results = [{m: [] for m in modes} for _ in ports]
        count, warm = (args.large_samples, 1) if size == 100 else (args.samples, 3)
        for i in range(-warm, count):
            for index in ((0, 1) if i % 2 == 0 else (1, 0)):
                target = results[index] if i >= 0 else {m: [] for m in modes}
                run_pair(args, buyers[index], items[:size], target)
        for label, samples in zip(('old', 'new'), results):
            report(label, size, samples)
    actual = {p['productId']: p['stockQty'] for p in seller.check('/api/merchant/catalog')['products']}
    for i, item in enumerate(items):
        used = 2 * (args.large_samples + 1) + (8 if i == 0 else 6 if i < 10 else 0) * (args.samples + 3)
        assert actual[item['productId']] == stock - used, '库存变化与成功次数不符'


if __name__ == '__main__':
    main()
