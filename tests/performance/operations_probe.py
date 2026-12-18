"""GG-026. Run only on disposable local instances. Output contains no session data."""
import argparse
from contextlib import ExitStack, redirect_stdout
from io import StringIO
from http.client import HTTPException
from json import dumps, load
from pathlib import Path
import shutil
from decimal import Decimal
from uuid import uuid4
from time import monotonic, sleep
from urllib.request import ProxyHandler, build_opener

from catalog_probe import fixture, sql
from expiry_backlog import prepare
from helpers import Session, new_user, product, store
from test_payment_expiry import mysql_session

FIELDS = ('sampledAt uptimeSeconds heapUsedBytes heapMaxBytes poolActive poolMax poolPending '
          'activeStreams requests60s errors60s slowRequests60s slowSql60s overdueGroups '
          'oldestOverdueSeconds').split()
POOL = ('poolActive', 'poolMax', 'poolPending')
OPS = '/api/admin/operations'
HTTP = build_opener(ProxyHandler({}))


def target(port, isolated):
    if not (__debug__ and isolated and 1024 <= port <= 65535 and port != 8080):
        raise ValueError('仅限本机非默认端口的独立测试实例，须开启 Python 断言')
    return f'http://127.0.0.1:{port}'


def snapshot(data):
    # Only record the public numeric contract. Missing or partial samples cannot look healthy.
    if not isinstance(data, dict) or not set(FIELDS).issubset(data):
        raise ValueError('监控响应字段不完整')
    unknown = all(data[k] is None for k in POOL)
    for key in FIELDS:
        if key in POOL and unknown:
            continue
        if type(data[key]) is not int or data[key] < 0:
            raise ValueError('无效读数 ' + key)
    return {key: data[key] for key in FIELDS}


def report(**data):
    print(dumps(data, ensure_ascii=False), flush=True)


def elapsed(start):
    return round(1000 * (monotonic() - start))


def public_ready(url):
    try:
        with HTTP.open(url + '/products/categories', timeout=1.5) as response:
            return response.status == 200 and isinstance(load(response), list)
    except (OSError, HTTPException, ValueError):
        return False


class Outage:
    def __init__(self):
        self.last_ok = self.down = None

    def observe(self, at, ok):
        if ok:
            if self.down is not None:
                return dict(last_ok_ms=self.last_ok, first_down_ms=self.down,
                            recovered_ms=at, observed_outage_ms=at - self.down)
            self.last_ok = at
        elif self.last_ok is not None and self.down is None:
            self.down = at
        return None


def new_process(before, after):
    # Uptime is rounded down to seconds. A retry or relogin on the same JVM is not a recovery.
    def boot(row):
        return row['sampledAt'] - row['uptimeSeconds'] * 1000
    return boot(after) > boot(before) + 1000 and boot(after) >= before['sampledAt'] - 1000


def read_marker(url, tag):
    # Uncached search reads the one visible product in this isolated, random batch.
    try:
        with HTTP.open(url + '/products?keyword=' + tag, timeout=1.5) as response:
            rows = load(response)
            if (len(rows) == 1 and rows[0]['productName'].startswith(tag)
                    and rows[0]['stockQty'] == 0):
                return rows[0]['productId']
    except (OSError, HTTPException, ValueError, KeyError, TypeError):
        pass
    return None


def measure_admin(admin):
    with admin.client.open(admin.base + OPS, timeout=2) as response:
        return snapshot(load(response))


def create_sale(port):
    buyer = new_user(port)
    uid = int(buyer.check('/api/me')['userId'])
    pid = int(product(store(port), '恢复演练样本', 1, 1))
    sale = buyer.check('/api/orders', dict(**buyer.delivery(), productId=pid, quantity=1,
                                          confirmedPrice=1, expectedUserId=uid, requestId=str(uuid4())))
    gid = int(sale['groupId'])
    buyer.pay(gid)
    return uid, pid, gid, int(sale['orderId'])


def sale_intact(args, receipt):
    uid, pid, gid, oid = receipt
    result = sql(args, f"""
        SELECT g.user_id, i.product_id, g.group_id, o.order_id, g.pay_status, o.order_status,
               i.quantity, i.sale_price, p.paid_amount, s.stock_qty,
               (SELECT COUNT(*) FROM stock_log WHERE product_id={pid} AND order_id={oid}
                  AND change_type='RESERVE' AND delta=-1),
               (SELECT COUNT(*) FROM stock_log WHERE product_id={pid} AND change_type='RELEASE')
        FROM checkout_group g JOIN sales_order o ON o.group_id=g.group_id
        JOIN order_item i ON i.order_id=o.order_id JOIN product s ON s.product_id=i.product_id
        JOIN payment_record p ON p.group_id=g.group_id
        WHERE g.group_id={gid} AND o.user_id={uid}""")
    fields = result.split('\t')
    return (len(fields) == 12 and fields[:4] == list(map(str, receipt))
            and fields[4:7] == ['PAID', 'TO_SHIP', '1']
            and Decimal(fields[7]) == Decimal(fields[8]) == 1
            and fields[9:] == ['0', '1', '0'])


def monitor(args, url, tag=None, marker=None, receipt=None):
    admin = Session(args.port, 'shop_admin')
    before = measure_admin(admin)
    start = monotonic()
    if args.mode == 'watch':
        samples, failures = 0, 0
        while elapsed(start) < args.seconds * 1000:
            try:
                data = measure_admin(admin)
                report(phase='sample', at_ms=elapsed(start), **data)
                samples += 1
            except (OSError, RuntimeError, HTTPException, ValueError):
                failures += 1
                report(phase='unavailable', at_ms=elapsed(start))
            sleep(min(5, max(0, args.seconds - (monotonic() - start))))
        report(phase='watch', samples=samples, failures=failures, passed=samples > 0 and not failures)
        return samples > 0 and not failures

    probe = Outage()
    previous = None
    while elapsed(start) < args.seconds * 1000:
        ok = public_ready(url)
        at = elapsed(start)
        if ok != previous:
            report(phase='up' if ok else 'down', at_ms=at)
            previous = ok
        result = probe.observe(at, ok)
        if result:
            # The process was replaced. Its in-memory admin session must no longer work.
            expired = admin.send(OPS)[0] == 401
            after = snapshot(Session(args.port, 'shop_admin').check(OPS))
            replaced = new_process(before, after)
            same_db = read_marker(url, tag) == marker
            reauthenticated = elapsed(start)
            intact = sale_intact(args, receipt)
            verified = expired and replaced and same_db and intact
            report(phase='restart', **result, admin_reauthenticated_ms=reauthenticated, paid_order_intact=intact,
                   previous_session_rejected=expired, new_jvm=replaced, same_database=same_db, uptime_after_s=after['uptimeSeconds'],
                   passed=verified)
            return verified
        sleep(.25)
    report(phase='restart', passed=False, reason='missing transition')
    return False


def check_ledger(rows, ids, stock):
    assert stock == len(ids) == len(rows)
    assert sorted(row[0] for row in rows) == sorted(ids)
    assert all(tuple(row[1:]) == (1, 1, 1, 0) for row in rows), '预占、系统释放、关单或付款记录异常'


def drill(args, url, query, tag, marker):
    admin = Session(args.port, 'shop_admin')
    assert measure_admin(admin)['overdueGroups'] == 0, '请使用无其他到期订单的独立实例'
    uid, pid, ids = prepare(args)
    n = args.groups
    groups = list(map(int, ids.split(',')))
    first = min(groups)
    scope = f'user_id={uid} AND group_id IN ({ids})'
    assert query(f'SELECT stock_qty FROM product WHERE product_id={pid}') == [('0',)]
    assert query(f"""UPDATE checkout_group SET expires_at=NOW(6)+INTERVAL 3 SECOND
                     WHERE {scope} AND pay_status='UNPAID' AND expires_at>NOW(6);
                     SELECT ROW_COUNT()""") == [(str(n),)]

    def since_due():
        return int(query(f"""SELECT TIMESTAMPDIFF(MICROSECOND, expires_at, NOW(6)) DIV 1000
                             FROM checkout_group WHERE group_id={first}""")[0][0])

    # Commit the common deadline first. No order writes in the transaction that holds the lock.
    first_seen = alert = None
    reads = failures = max_gap = 0
    last = monotonic()
    assert query(f"""START TRANSACTION; SELECT pay_status FROM checkout_group
                     WHERE user_id={uid} AND group_id={first} FOR UPDATE""") == [('UNPAID',)]
    try:
        assert since_due() < 0, '未能在到期前取得行锁'
        while since_due() <= 15000:
            if read_marker(url, tag) == marker:
                reads += 1
            else:
                failures += 1
            max_gap = max(max_gap, elapsed(last))
            last = monotonic()
            metrics = measure_admin(admin)
            if metrics['overdueGroups']:
                assert metrics['overdueGroups'] == n
                if first_seen is None:
                    first_seen = since_due()
                if metrics['oldestOverdueSeconds'] >= 10 and alert is None:
                    alert = since_due()
                # Allow an independent UI check without moving the first detection time.
                if alert is not None and since_due() >= 11600:
                    break
            sleep(.2)
        assert alert is not None and first_seen is not None, '未观测到积压告警'
        # By the alert threshold at least one five-second scan should have reached this row.
        assert query(f"""SELECT COUNT(*) FROM performance_schema.data_locks
            WHERE object_schema='shopping_lab' AND object_name='checkout_group'
            AND index_name='PRIMARY' AND lock_status='WAITING' AND lock_data='{first}'""") == [('1',)]
        assert read_marker(url, tag) == marker
        held = since_due()
    finally:
        query('ROLLBACK')

    released = monotonic()
    while True:
        metrics = measure_admin(admin)
        if not metrics['overdueGroups']:
            assert query(f"""SELECT COUNT(*) FROM checkout_group
                             WHERE {scope} AND pay_status='EXPIRED'""") == [(str(n),)]
            break
        assert elapsed(released) < 15000, '释放行锁后仍有积压'
        sleep(.1)
    drained = elapsed(released)
    assert metrics['oldestOverdueSeconds'] == 0
    assert query(f"""SELECT COUNT(*), SUM(o.order_status='EXPIRED' AND o.user_id={uid}
                        AND i.product_id={pid} AND i.quantity=1 AND i.sale_price=1)
                     FROM sales_order o LEFT JOIN order_item i ON i.order_id=o.order_id
                     WHERE o.group_id IN ({ids})""") == [(str(n), str(n))]
    rows = query(f"""
        SELECT g.group_id,
          (SELECT COUNT(*) FROM stock_log l WHERE l.order_id=o.order_id
             AND l.product_id={pid} AND l.change_type='RESERVE' AND l.delta=-1),
          (SELECT COUNT(*) FROM stock_log l WHERE l.order_id=o.order_id AND l.product_id={pid}
             AND l.change_type='RELEASE' AND l.delta=1 AND l.actor_id IS NULL),
          (SELECT COUNT(*) FROM order_status_log e WHERE e.order_id=o.order_id
             AND e.from_status='UNPAID' AND e.to_status='EXPIRED' AND e.actor_id IS NULL),
          (SELECT COUNT(*) FROM payment_record p WHERE p.group_id=g.group_id)
        FROM checkout_group g JOIN sales_order o ON o.group_id=g.group_id
        WHERE g.user_id={uid} AND g.group_id IN ({ids}) AND g.pay_status='EXPIRED'
          AND o.order_status='EXPIRED'""")
    stock = int(query(f'SELECT stock_qty FROM product WHERE product_id={pid}')[0][0])
    check_ledger([tuple(map(int, row)) for row in rows], groups, stock)
    passed = (0 <= first_seen <= alert and 10000 <= alert <= held and drained <= 10000
              and not failures and reads >= 10 and max_gap <= 2000)
    report(phase='lock', groups=n, detected_from_due_ms=first_seen, alert_from_due_ms=alert,
           releasing_from_due_ms=held, observed_lock_wait=True, public_reads=reads,
           public_failures=failures, max_sample_gap_ms=max_gap,
           drained_after_unlock_ms=drained, slow_sql_after=metrics['slowSql60s'],
           expired=len(rows), stock=stock, paid=0, passed=passed)
    return passed


def checked_run(args, url, tag):
    marker = read_marker(url, tag)
    assert marker is not None, '应用与指定的临时数据库不匹配'
    if args.mode == 'restart':
        receipt = create_sale(args.port)
        assert sale_intact(args, receipt), '重启前模拟付款记录不完整'
        return monitor(args, url, tag, marker, receipt)
    command = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
               '--protocol=TCP', '--host=127.0.0.1', '--batch', '--raw', '-N', '--unbuffered',
               '--skip-reconnect', '--default-character-set=utf8mb4', 'shopping_lab']
    with mysql_session(command) as query:
        return drill(args, url, query, tag, marker)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=['lock', 'watch', 'restart'], required=True)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--seconds', type=int, default=90)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path)
    parser.add_argument('--groups', type=int, default=20)
    args = parser.parse_args()
    url = target(args.port, args.isolated_test_db)
    if not (1 <= args.seconds <= 3600 and 1 <= args.groups <= 100):
        parser.error('请检查探针时长和小批演练规模')
    if args.mode in ('lock', 'restart'):
        if not (args.mysql and args.client_config and args.client_config.is_file()):
            parser.error('故障演练需要独立 MySQL 与客户端配置')
        if int(sql(args, 'SELECT @@port')) == 3306:
            parser.error('拒绝默认数据库端口')
        with ExitStack() as stack:
            with redirect_stdout(StringIO()):
                tag = stack.enter_context(fixture(args, 1))
            passed = checked_run(args, url, tag)
    else:
        passed = monitor(args, url)
    if not passed:
        raise SystemExit('演练或采样未通过')


if __name__ == '__main__':
    main()
