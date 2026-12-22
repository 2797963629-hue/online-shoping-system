"""GG-022/037/051 本机或双机隔离库单品争抢。每人只发一笔订单，核账后另行模拟付款。"""
import argparse
from bisect import bisect_left, bisect_right
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing, contextmanager, ExitStack, redirect_stdout
from heapq import heappop, heappush
from http.client import HTTPConnection
from io import StringIO
import json
from math import ceil, isclose, isfinite
from pathlib import Path
from queue import SimpleQueue
import shutil
import subprocess
import sys
from threading import Barrier, Lock, local
from time import perf_counter
from typing import NamedTuple
from unittest.mock import patch
from uuid import UUID, uuid4

import catalog_probe
import restore_probe
import split_preflight
from catalog_probe import sql as guarded_sql
from hot_evidence import assess

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import product, store

PRICE = 2.50
worker = local()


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
    if getattr(args, 'app_host', None) is not None:
        # 每批造数、清理及核验均在实际连接内先复核 UUID 和端口。
        return guarded_sql(args, query)
    cmd = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
           '--protocol=TCP', '--host=127.0.0.1', '--batch', '--raw', '-N',
           '--default-character-set=utf8mb4', 'shopping_lab']
    # 禁止透传 mysql 的错误输出，避免泄露连接身份、查询及文件位置。
    return subprocess.run(cmd, input=query, capture_output=True, encoding='utf-8',
                          timeout=30, check=True).stdout.strip()


@contextmanager
def connections(port, count, *, app_host='127.0.0.1'):
    # 初始化时只创建客户端。每条工作线程独占一个客户端，认证只来自当前请求。
    clients = SimpleQueue()

    def bind():
        worker.connection = clients.get_nowait()

    with ExitStack() as stack:
        for _ in range(count):
            clients.put(stack.enter_context(closing(HTTPConnection(app_host, port, timeout=30))))
        with ThreadPoolExecutor(count, initializer=bind) as pool:
            yield pool


def request(port, method, path, payload=None, cookie='', *, app_host='127.0.0.1'):
    def send(conn):
        conn.request(method, path, None if payload is None else json.dumps(payload).encode(),
                     {'Content-Type': 'application/json', 'Cookie': cookie})
        response = conn.getresponse()
        status, raw = response.status, response.read()
        session = response.getheader('Set-Cookie', '').split(';', 1)[0]
        return status, json.loads(raw) if raw else {}, session

    conn = getattr(worker, 'connection', None)
    if conn is None:
        with closing(HTTPConnection(app_host, port, timeout=30)) as one:
            return send(one)
    try:
        return send(conn)
    except Exception:
        conn.close()
        raise


def verify_instance(args):
    # 仅向已指定的隔离库临时写入样本。应用先只读搜索，清理成功后才能注册。
    # 沿用本脚本捕获 mysql 错误的调用方式，同时隐藏 fixture 的标记及清理输出。
    with redirect_stdout(StringIO()), patch.object(catalog_probe, 'sql', sql), catalog_probe.fixture(args, 1) as tag:
        host = getattr(args, 'app_host', None)
        status, rows, _ = request(args.port, 'GET', '/products?keyword=' + tag, app_host=host or '127.0.0.1')
        if (status != 200 or not isinstance(rows, list) or len(rows) != 1
                or not rows[0]['productName'].startswith(tag + ' ') or rows[0]['stockQty'] != 0
                or type(rows[0]['productId']) is not int or rows[0]['productId'] <= 0):
            raise ValueError
        if host:
            if not tag.isascii() or not tag.isalnum():
                raise ValueError
            marker = sql(args, f"SELECT product_id FROM v_active_product WHERE product_name LIKE '{tag} %'")
            if marker != str(rows[0]['productId']):
                raise ValueError


def register(port, *, app_host='127.0.0.1'):
    login = 'hot_' + uuid4().hex
    status, profile, cookie = request(port, 'POST', '/api/accounts',
                                      dict(loginName=login, password=str(uuid4())), app_host=app_host)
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


def prepare_split(args, first, pid, report, deadline):
    """六路注册并建立地址，至多另两路保活。保活完成后才能启动预连接。"""
    buyers, payloads, idle = [], [], []
    seen = [{value} for value in first]
    identity_lock = Lock()
    report.update(prepared_buyers=0, keep_alive_profiles=0)

    def create(index):
        if perf_counter() >= deadline:
            raise TimeoutError
        buyer = first if index == 0 else register(args.port)
        if perf_counter() >= deadline:
            raise TimeoutError
        if index:
            with identity_lock:
                for column, value in zip(seen, buyer, strict=True):
                    if value in column:
                        raise ValueError
                    column.add(value)
        return buyer, prepare(args.port, buyer, pid)

    def refresh(buyer):
        code, profile, _ = request(args.port, 'GET', '/api/me', cookie=buyer.cookie)
        if (code != 200 or type(profile['userId']) is not int or profile['userId'] != buyer.uid
                or profile['loginName'] != buyer.login):
            raise ValueError
        return buyer

    jobs, checks = set(), set()
    cursor = 0
    first_due = perf_counter() + 600
    next_read = 0
    with connections(args.port, 8, app_host=args.app_host) as pool:
        while cursor < args.users or jobs or checks:
            now = perf_counter()
            if now >= deadline:
                raise TimeoutError
            while cursor < args.users and len(jobs) < 6:
                jobs.add(pool.submit(create, cursor))
                cursor += 1
            wake = deadline
            if jobs and idle and len(checks) < 2:
                due = max(idle[0][0], next_read)
                if now >= due:
                    checks.add(pool.submit(refresh, heappop(idle)[1]))
                    # 相当于混合负载两个分片各间隔 85 ms 的上限。
                    next_read = now + 0.043
                if idle and len(checks) < 2:
                    wake = min(deadline, max(idle[0][0], next_read))
            ready, _ = wait(jobs | checks, timeout=wake - now, return_when=FIRST_COMPLETED)
            for task in ready:
                if task in jobs:
                    jobs.remove(task)
                    buyer, payload = task.result()
                    buyers.append(buyer)
                    payloads.append(payload)
                    report['prepared_buyers'] += 1
                    due = first_due if buyer is first else perf_counter() + 600
                else:
                    checks.remove(task)
                    buyer = task.result()
                    report['keep_alive_profiles'] += 1
                    due = perf_counter() + 600
                heappush(idle, (due, buyer))
    if perf_counter() >= deadline:
        raise TimeoutError
    return buyers, payloads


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


def preconnect(port, pid, name, buyers, payloads, *, app_host=None):
    # Cookie 和每笔回执只通过匿名管道传递，命令行与报告仅保留聚合值。
    customers = [dict(cookie=b.cookie, payload=p.decode('utf-8'))
                 for b, p in zip(buyers, payloads, strict=True)]
    config = dict(isolated=True, port=port, customers=customers)
    if app_host is not None:
        config['appHost'] = app_host
    process = subprocess.run(['node', str(Path(__file__).with_name('hot_burst.cjs'))],
                             input=json.dumps(config),
                             capture_output=True, encoding='utf-8', timeout=110, check=True)
    data = json.loads(process.stdout)

    def duration(value):
        if type(value) not in (int, float) or not isfinite(value) or not 0 <= value <= 110000:
            raise ValueError
        return value

    samples, starts, sent, ends = [], [], [], []
    for buyer, result in zip(buyers, data['results'], strict=True):
        status = result['status']
        if type(status) is not int or not (status == 0 or 100 <= status <= 599):
            raise ValueError
        outcome = classify(status, result['body'], pid, name)
        start, finish, ms = result['startMs'], result['sentMs'], result['ms']
        if start is not None:
            starts.append(duration(start))
            end = duration(start + duration(ms))
        if finish is None:
            if status not in (0, 408) or (start is None and ms is not None):
                raise ValueError
            samples.append(Sample(outcome))
            continue
        if start is None or not start <= duration(finish) <= end + 1e-6:
            raise ValueError
        sent.append(finish)
        ends.append(end)
        sale = None
        if outcome == 'success':
            body = result['body']
            sale = Sale(buyer.uid, buyer.token, body['orderId'], body['groupId'])
        samples.append(Sample(outcome, finish / 1000, ms, sale))

    # 从 finish 到响应结束才算在途。重建区间，允许同一时刻先结束或先发出。
    connected, peak = data['preconnected'], data['peakInFlight']
    ends.sort()
    low = high = int(bool(sent))
    for i, at in enumerate(sorted(sent), 1):
        low = max(low, i - bisect_right(ends, at + 1e-6))
        high = max(high, i - bisect_left(ends, at - 1e-6))
    if (type(connected) is not int or not len(starts) <= connected <= len(buyers)
            or type(peak) is not int or not low <= peak <= high):
        raise ValueError
    for key, times in [('launchSpanMs', starts), ('sendSpanMs', sent)]:
        span = max(times) - min(times) if times else 0
        if not isclose(duration(data[key]), span, abs_tol=1e-6):
            raise ValueError

    metrics = summary(samples)
    metrics.update(preconnected=connected, launched=len(starts), peak_in_flight=peak,
                   launch_span_ms=round(data['launchSpanMs'], 3))
    for q in (95, 99):
        metrics[f'end_to_end_p{q}_ms'] = round(ends[ceil(q * len(ends) / 100) - 1], 3) if ends else None
    return samples, metrics


def locks(args):
    # 与服务端监控采用同一状态命令，无需额外授权读取 performance_schema.global_status。
    rows = sql(args, """SHOW GLOBAL STATUS WHERE Variable_name IN
                        ('Innodb_row_lock_waits','Innodb_row_lock_time')""")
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


def pay(port, buyers, sales, *, app_host='127.0.0.1'):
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

    with connections(port, 8, app_host=app_host) as pool:
        counts = Counter(success=0, timeout=0, error=0)
        counts.update(pool.map(settle, sales))
    return counts


def setup(args, first, report, target, deadline):
    owner = store(args.port, **target)
    pid = int(product(owner, '热点测试', PRICE, args.stock))
    item = owner.check(f'/products/{pid}')
    if item['productId'] != pid or item['stockQty'] != args.stock or item['unitPrice'] != PRICE:
        raise ValueError
    if target:
        buyers, payloads = prepare_split(args, first, pid, report, deadline)
    else:
        with connections(args.port, 5) as pool:
            buyers = [first, *pool.map(lambda _: register(args.port), range(args.users - 1))]
            if any(len(set(column)) != args.users for column in zip(*buyers)):
                raise ValueError
            payloads = list(pool.map(lambda b: prepare(args.port, b, pid), buyers))
    return pid, item, buyers, payloads


def run(args, first, report):
    report['phase'] = 'prepare'
    start = perf_counter()
    target = dict(app_host=args.app_host) if getattr(args, 'app_host', None) else {}
    try:
        pid, item, buyers, payloads = setup(args, first, report, target, start + 3600)
    finally:
        report['prepare_ms'] = round((perf_counter() - start) * 1000, 2)
    report['phase'] = 'orders'
    waits, ms = locks(args)
    if args.preconnect:
        samples, metrics = preconnect(args.port, pid, item['productName'], buyers, payloads, **target)
        report.update(metrics)
    else:
        samples = burst(args.port, pid, item['productName'], buyers, payloads)
        report.update(summary(samples))
    after_waits, after_ms = locks(args)
    report.update(phase='reserved', row_lock_waits=after_waits-waits, row_lock_ms=after_ms-ms)
    sales = [sample.sale for sample in samples if sample.sale]
    report['reserved'] = reconcile(pid, args.stock, sales, snapshot(args, pid, buyers), paid=False)
    if not report['reserved']['passed']:
        return
    report['phase'] = 'payment'
    payments = pay(args.port, buyers, sales, **target)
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
    parser.add_argument('--app-host', help='双机万人预连接专用，须为 SSH 对端的私网 IPv4')
    parser.add_argument('--server-uuid', type=UUID)
    parser.add_argument('--ssh-pid', type=int)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--users', type=int, required=True)
    parser.add_argument('--stock', type=int, required=True)
    parser.add_argument('--preconnect', action='store_true',
                        help='Node 预连接，仅允许 300、1000、3000、10000 人，库存为人数的十分之一')
    args = parser.parse_args(argv)
    if not (__debug__ and args.isolated_test_db and args.mysql and args.client_config.is_file()
            and 1024 <= args.port <= 65535 and args.port not in (8080, 3306)):
        raise ValueError
    if args.preconnect:
        if not (args.users in (300, 1000, 3000, 10000) and args.stock * 10 == args.users
                and shutil.which('node')):
            raise ValueError
    elif not (1 <= args.users <= 500 and 1 <= args.stock <= 10000):
        raise ValueError
    if args.app_host is not None:
        if not (args.preconnect and args.users == 10000 and args.server_uuid
                and args.ssh_pid and args.ssh_pid > 0 and split_preflight.private_ipv4(args.app_host)):
            raise ValueError
    elif args.ssh_pid is not None or args.server_uuid is not None:
        raise ValueError
    return args


def main(argv=None):
    report = dict(phase='arguments', passed=False)
    args = None
    try:
        args = options(argv)
        report.update(phase='database', users=args.users, stock=args.stock)
        if args.app_host is not None:
            report['phase'] = 'preflight'
            args.verified_db = split_preflight.preflight(args)
            expected_port = args.verified_db.port
            report.update(private_preflight=True, phase='database')
        elif args.preconnect:
            expected_port, _ = restore_probe.client(args.client_config)
            if expected_port == args.port:
                raise ValueError
            restore_probe.Instance(args, args.client_config, expected_port).identify(source=True)
        port = int(sql(args, 'SELECT @@port'))
        if not 1024 <= port <= 65535 or port == 3306 or (args.preconnect and port != expected_port):
            raise ValueError
        if args.app_host is not None:
            locks(args)
        report['phase'] = 'identity'
        verify_instance(args)
        first = register(args.port, app_host=args.app_host or '127.0.0.1')
        if sql(args, f'SELECT login_name FROM user_account WHERE user_id={first.uid}') != first.login:
            raise ValueError
        run(args, first, report)
    except Exception as error:
        report.update(passed=False, error=type(error).__name__)
        if isinstance(error, split_preflight.PreflightError):
            report['preflight_stage'] = str(error)
    if args and args.app_host:
        report = assess(report)
    print(json.dumps(report, allow_nan=False))
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
