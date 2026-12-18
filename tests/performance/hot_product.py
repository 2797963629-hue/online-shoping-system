"""GG-022 本机隔离库单品争抢。每人只发一笔订单，核账后另行模拟付款。"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
from http.client import HTTPConnection
from io import StringIO
import json
from math import ceil
from pathlib import Path
import shutil
import subprocess
import sys
from threading import Barrier
from time import perf_counter
from typing import NamedTuple
from unittest.mock import patch
from uuid import uuid4

import catalog_probe

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import product, store

PRICE = 2.50


class Buyer(NamedTuple):
    uid: int
    login: str
    cookie: str
    token: str


class Sale(NamedTuple):
    uid: int
    token: str
    order: int
    group: int


class Sample(NamedTuple):
    outcome: str
    start: float | None = None
    ms: float | None = None
    sale: Sale | None = None


def sql(args, query):
    cmd = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
           '--protocol=TCP', '--host=127.0.0.1', '--batch', '--raw', '-N',
           '--default-character-set=utf8mb4', 'shopping_lab']
    # 禁止透传 mysql 的错误输出，避免泄露连接身份、查询及文件位置。
    return subprocess.run(cmd, input=query, capture_output=True, encoding='utf-8',
                          timeout=30, check=True).stdout.strip()


def request(port, method, path, payload=None, cookie=''):
    with closing(HTTPConnection('127.0.0.1', port, timeout=30)) as conn:
        conn.request(method, path, None if payload is None else json.dumps(payload).encode(),
                     {'Content-Type': 'application/json', 'Cookie': cookie})
        response = conn.getresponse()
        status, raw = response.status, response.read()
        session = response.getheader('Set-Cookie', '').split(';', 1)[0]
        return status, json.loads(raw) if raw else {}, session


def verify_instance(args):
    # 仅向已指定的隔离库临时写入样本。应用先只读搜索，清理成功后才能注册。
    # 沿用本脚本捕获 mysql 错误的调用方式，同时隐藏 fixture 的标记及清理输出。
    with redirect_stdout(StringIO()), patch.object(catalog_probe, 'sql', sql), catalog_probe.fixture(args, 1) as tag:
        status, rows, _ = request(args.port, 'GET', '/products?keyword=' + tag)
        if (status != 200 or not isinstance(rows, list) or len(rows) != 1
                or not rows[0]['productName'].startswith(tag + ' ') or rows[0]['stockQty'] != 0
                or type(rows[0]['productId']) is not int or rows[0]['productId'] <= 0):
            raise ValueError


def register(port):
    login = 'hot_' + uuid4().hex
    status, profile, cookie = request(port, 'POST', '/api/accounts',
                                      dict(loginName=login, password=str(uuid4())))
    if (status != 201 or not cookie or profile['loginName'] != login or profile['roleCode'] != 'customer'
            or type(profile['userId']) is not int or profile['userId'] < 1):
        raise ValueError
    return Buyer(profile['userId'], login, cookie, str(uuid4()))


def prepare(port, buyer, pid):
    path = '/api/me/addresses'
    address = dict(recipient='实验顾客', phone='13800000000', location='测试路 1 号')
    if request(port, 'POST', path, address, buyer.cookie)[0] != 201:
        raise ValueError
    status, addresses, _ = request(port, 'GET', path, cookie=buyer.cookie)
    if status != 200 or len(addresses) != 1:
        raise ValueError
    return json.dumps(dict(expectedUserId=buyer.uid, requestId=buyer.token,
                           addressId=addresses[0]['addressId'], revision=addresses[0]['revision'],
                           productId=pid, quantity=1, confirmedPrice=PRICE)).encode()


def classify(status, body, pid, name):
    if status in (408, 504):
        return 'timeout'
    if status == 409:
        if isinstance(body, dict) and body.get('detail') == name + ' 库存不足，请调整数量。':
            return 'sold_out'
        return 'conflict'
    if status == 200 and isinstance(body, dict):
        if (all(type(body.get(k)) is int and body[k] > 0 for k in ('orderId', 'groupId', 'quantity'))
                and body.get('productId') == pid and body['quantity'] == 1
                and body.get('salePrice') == body.get('orderAmount') == PRICE
                and body.get('payStatus') == 'UNPAID'):
            return 'success'
    return 'error'


def burst(port, pid, name, buyers, payloads):
    gate = Barrier(len(buyers), timeout=45)

    def order(buyer, payload):
        headers = {'Content-Type': 'application/json', 'Accept': 'application/json, application/problem+json',
                   'Cookie': buyer.cookie}
        with closing(HTTPConnection('127.0.0.1', port, timeout=30)) as conn:
            try:
                conn.connect()
            except OSError as error:
                # 未能建立连接也计入失败，保留其他顾客的实发数据。
                gate.wait()
                return Sample('timeout' if isinstance(error, TimeoutError) else 'error')
            # 每人独立、预连接的套接字，时差按客户端开始发送请求的时间计算。
            gate.wait()
            start = perf_counter()
            sale = None
            try:
                conn.request('POST', '/api/orders', payload, headers)
                response = conn.getresponse()
                raw = response.read()
                try:
                    body = json.loads(raw) if raw else {}
                except ValueError:
                    body = None  # 非 JSON 的网关超时仍按 HTTP 状态计数
                outcome = classify(response.status, body, pid, name)
                if outcome == 'success':
                    sale = Sale(buyer.uid, buyer.token, body['orderId'], body['groupId'])
            except TimeoutError:
                outcome = 'timeout'
            except Exception:
                outcome = 'error'
            return Sample(outcome, start, (perf_counter() - start) * 1000, sale)

    with ThreadPoolExecutor(len(buyers)) as pool:
        return list(pool.map(order, buyers, payloads))


def summary(samples):
    counts = dict.fromkeys(('success', 'sold_out', 'conflict', 'timeout', 'error'), 0)
    for sample in samples:
        counts[sample.outcome] += 1
    starts = sorted(s.start for s in samples if s.start is not None)
    ms = sorted(s.ms for s in samples if s.ms is not None)
    n = len(starts)
    offsets = [(t - starts[0]) * 1000 for t in starts]

    def percentile(values, fraction):
        return round(values[ceil(fraction * n) - 1], 3) if n else None

    return dict(sent=n, counts=counts, send_span_ms=percentile(offsets, 1),
                send_p50_ms=percentile(offsets, .50), send_p95_ms=percentile(offsets, .95),
                send_p99_ms=percentile(offsets, .99), p95_ms=percentile(ms, .95), p99_ms=percentile(ms, .99))


def locks(args):
    rows = sql(args, """SELECT LOWER(variable_name), variable_value FROM performance_schema.global_status
                        WHERE variable_name IN ('Innodb_row_lock_waits','Innodb_row_lock_time')""")
    counters = {key.lower(): int(value) for key, value in (row.split() for row in rows.splitlines())}
    return counters['innodb_row_lock_waits'], counters['innodb_row_lock_time']


def snapshot(args, pid, buyers):
    ids = ','.join(str(b.uid) for b in buyers)
    # 从本轮全部新顾客及该商品取并集，不能因失败请求没有回执就漏掉已提交的订单或空组。
    data = sql(args, f"""
        START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;
        SELECT JSON_ARRAY('product', shop_id, stock_qty, unit_price) FROM product WHERE product_id={pid};
        SELECT JSON_ARRAY('ledger', shop_id, change_type, before_qty, delta, after_qty, order_id, actor_id)
        FROM stock_log WHERE product_id={pid} ORDER BY log_id;
        SELECT JSON_ARRAY('orders',g.user_id,BIN_TO_UUID(g.request_id),o.order_id,g.group_id,
                          o.user_id,BIN_TO_UUID(o.request_id),g.source,g.pay_status,o.order_status,
                          o.shop_id,i.product_id,i.quantity,i.sale_price,p.paid_amount)
        FROM checkout_group g
        LEFT JOIN sales_order o ON o.group_id=g.group_id
        LEFT JOIN order_item i ON i.order_id=o.order_id
        LEFT JOIN payment_record p ON p.group_id=g.group_id
        WHERE g.user_id IN ({ids}) OR o.user_id IN ({ids}) OR i.product_id={pid};
        COMMIT;
    """)
    rows = dict(product=[], ledger=[], orders=[])
    for line in data.splitlines():
        table, *row = json.loads(line)
        rows[table].append(row)
    return rows


def reconcile(pid, stock, sales, rows, paid):
    (shop, remaining, price), = rows['product']
    pay_status, order_status, amount = ('PAID', 'TO_SHIP', PRICE) if paid else ('UNPAID', 'UNPAID', None)
    expected = Counter((s.uid, s.token, s.order, s.group, s.uid, s.token, 'DIRECT',
                        pay_status, order_status, shop, pid, 1, PRICE, amount) for s in sales)
    # 单品每人一单，逐笔比对两处身份、请求号和明细，不能用全场总额相等代替。
    orders_match = Counter(map(tuple, rows['orders'])) == expected
    unique = all(len(set(column)) == len(sales) for column in zip(*sales))
    ledger = rows['ledger']
    chain = bool(ledger) and ledger[0][:6] == [shop, 'MANUAL', 0, stock, stock, None]
    for index, row in enumerate(ledger[1:]):
        qty = stock - index
        chain = chain and qty > 0 and row[:5] == [shop, 'RESERVE', qty, -1, qty-1]
    reservations = Counter((row[5], row[6]) for row in ledger[1:])
    ledger_match = chain and reservations == Counter((s.order, s.uid) for s in sales)
    inventory = price == PRICE and remaining == stock - len(sales) >= 0
    payments = [row[-1] for row in rows['orders'] if row[-1] is not None]
    return dict(orders=len(rows['orders']), reserves=sum(r[1] == 'RESERVE' for r in ledger),
                remaining=remaining, payments=len(payments), paid_amount=sum(payments),
                unique=unique, orders_match=orders_match, ledger_match=ledger_match,
                inventory_match=inventory, passed=unique and orders_match and ledger_match and inventory)


def pay(port, buyers, sales):
    cookies = {b.uid: b.cookie for b in buyers}

    def settle(sale):
        try:
            code, _, _ = request(port, 'PUT', f'/api/me/groups/{sale.group}/pay', {}, cookies[sale.uid])
            if code == 204:
                return 'success'
            return 'timeout' if code in (408, 504) else 'error'
        except TimeoutError:
            return 'timeout'
        except Exception:
            return 'error'

    with ThreadPoolExecutor(8) as pool:
        counts = Counter(success=0, timeout=0, error=0)
        counts.update(pool.map(settle, sales))
    return counts


def run(args, first, report):
    report['phase'] = 'prepare'
    start = perf_counter()
    owner = store(args.port)
    pid = int(product(owner, '热点测试', PRICE, args.stock))
    item = owner.check(f'/products/{pid}')
    if item['productId'] != pid or item['stockQty'] != args.stock or item['unitPrice'] != PRICE:
        raise ValueError
    with ThreadPoolExecutor(5) as pool:
        buyers = [first, *pool.map(lambda _: register(args.port), range(args.users - 1))]
        if any(len(set(column)) != args.users for column in zip(*buyers)):
            raise ValueError
        payloads = list(pool.map(lambda b: prepare(args.port, b, pid), buyers))
    report.update(phase='orders', prepare_ms=round((perf_counter() - start) * 1000, 2))
    waits, ms = locks(args)
    samples = burst(args.port, pid, item['productName'], buyers, payloads)
    report.update(summary(samples))
    after_waits, after_ms = locks(args)
    report.update(phase='reserved', row_lock_waits=after_waits-waits, row_lock_ms=after_ms-ms)
    sales = [sample.sale for sample in samples if sample.sale]
    report['reserved'] = reconcile(pid, args.stock, sales, snapshot(args, pid, buyers), paid=False)
    if not report['reserved']['passed']:
        return
    report['phase'] = 'payment'
    payments = pay(args.port, buyers, sales)
    report['payment_counts'] = payments
    report['final'] = reconcile(pid, args.stock, sales, snapshot(args, pid, buyers), paid=True)
    expected = min(args.users, args.stock)
    passed = (len(sales) == payments['success'] == expected
              and report['counts']['sold_out'] == args.users - expected
              and after_waits >= waits and after_ms >= ms and report['final']['passed'])
    report.update(phase='complete', passed=passed)


class Arguments(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError

    def print_help(self, file=None):
        print(json.dumps(dict(help=self.format_help())), file=file)


def options(argv):
    parser = Arguments(allow_abbrev=False, description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--users', type=int, required=True)
    parser.add_argument('--stock', type=int, required=True)
    args = parser.parse_args(argv)
    if not (__debug__ and args.isolated_test_db and args.mysql and args.client_config.is_file()
            and 1024 <= args.port <= 65535 and args.port != 8080
            and 1 <= args.users <= 500 and 1 <= args.stock <= 10000):
        raise ValueError
    return args


def main(argv=None):
    report = dict(phase='arguments', passed=False)
    try:
        args = options(argv)
        report.update(phase='database', users=args.users, stock=args.stock)
        port = int(sql(args, 'SELECT @@port'))
        if not 1024 <= port <= 65535 or port == 3306:
            raise ValueError
        report['phase'] = 'identity'
        verify_instance(args)
        first = register(args.port)
        if sql(args, f'SELECT login_name FROM user_account WHERE user_id={first.uid}') != first.login:
            raise ValueError
        run(args, first, report)
    except Exception as error:
        report.update(passed=False, error=type(error).__name__)
    print(json.dumps(report))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
