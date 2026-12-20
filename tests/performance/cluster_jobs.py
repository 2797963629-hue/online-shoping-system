"""GG-035. Exercise two running schedulers on a disposable MySQL 8.4 instance.

Only use a dedicated pair of nodes and a private test database. Two different
waiting threads must be observed on the same record before the lock is freed.
The generated accounts and two purchases remain available for reconciliation.
"""
import argparse
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import re
import shutil
import sys
from time import monotonic, sleep
from uuid import uuid4

from restore_probe import IDENTITY, client

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import ORDERS, new_user, product, store
from test_payment_expiry import mysql_session


def require(ok):
    if not ok:
        raise ValueError


def options(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--peer', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--isolated-test-db', action='store_true')
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--compose', action='store_true')
    source.add_argument('--client-config', type=Path)
    args = parser.parse_args(argv)
    require(args.isolated_test_db and args.port != args.peer)
    require(all(1024 <= p <= 65535 and p not in (8080, 3306) for p in (args.port, args.peer)))
    return args


def command(args):
    flags = ['--batch', '--raw', '--skip-column-names', '--unbuffered', '--skip-reconnect',
             '--default-character-set=utf8mb4', '--database=shopping_lab']
    if args.compose:
        require(re.fullmatch(r'gougo-(?:ci|cluster|test)-[a-z0-9_-]+', os.getenv('COMPOSE_PROJECT_NAME', '')))
        return ['docker', 'compose', 'exec', '-T', 'db', 'sh', '-ec',
                'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot "$@"', 'mysql', *flags], 3306
    require(args.mysql and args.client_config.is_file())
    port, _ = client(args.client_config)
    require(port not in (args.port, args.peer))
    return [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
            '--protocol=TCP', '--host=127.0.0.1', f'--port={port}', *flags], port


def read_marker(port, pid):
    conn = HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        conn.request('GET', f'/products/{pid}')
        response = conn.getresponse()
        require(response.status == 200)
        item = json.load(response)
        require(item['productId'] == pid and item['stockQty'] == 0)
        return item['productName']
    finally:
        conn.close()


def prove_nodes(query, ports, tag):
    # Use a fresh, unsellable marker, so even identical copies of the seed fail.
    require(re.fullmatch('[a-z0-9]+', tag))
    (count, raw_pid), = query(f"""
        INSERT INTO product(category_id, shop_id, product_name, unit_price, is_active)
        SELECT 20, shop_id, '{tag}', 1, 1 FROM shop WHERE enabled=1 ORDER BY shop_id LIMIT 1;
        SELECT ROW_COUNT(), LAST_INSERT_ID()""")
    pid = int(raw_pid)
    require(count == '1' and pid > 0)
    try:
        for port in ports:
            require(read_marker(port, pid) == tag)
    finally:
        require(query(f"""DELETE FROM product WHERE product_id={pid} AND product_name='{tag}'
                      AND stock_qty=0; SELECT ROW_COUNT()""") == [('1',)])


def compete(query, table, key, shift):
    column = {'checkout_group': 'group_id', 'sales_order': 'order_id'}[table]
    require(query(shift + '; SELECT ROW_COUNT()') == [('1',)])
    # Commit a slightly future deadline first. Both scans can see the candidate
    # even though the following transaction prevents its state from changing.
    lock = f'SELECT 1 FROM {table} WHERE {column}={key} FOR UPDATE'
    try:
        require(query('START TRANSACTION; ' + lock) == [('1',)])
        started = monotonic()
        while monotonic() - started < 20:
            rows = query(f"""
                SELECT COUNT(DISTINCT thread_id) FROM performance_schema.data_locks
                WHERE object_schema='shopping_lab' AND object_name='{table}'
                  AND index_name='PRIMARY' AND lock_status='WAITING' AND lock_data='{key}'""")
            require(rows in ([('0',)], [('1',)], [('2',)]))
            if rows == [('2',)]:
                break
            sleep(.1)
        else:
            raise TimeoutError
    finally:
        query('ROLLBACK')
    # Queue behind the two schedulers. Autocommit releases this read immediately.
    require(query(lock) == [('1',)])
    return round((monotonic() - started) * 1000)


def verify_result(refund, pay, state, stock, events, logs, payments, refunds):
    reserve = [('RESERVE', '8', '-2', '6', '0')]
    if refund:
        require((pay, state, stock) == ('PAID', 'REFUNDED', 6))
        require(events == [('UNPAID', '0'), ('TO_SHIP', '0'), ('SHIPPED', '0'), ('REFUNDED', '1')])
        # The shop acknowledged receipt but never inspected the item.
        require(logs == reserve)
        require(payments == [('2.00',)] and refunds == [('TIMEOUT', '2.00')])
    else:
        require((pay, state, stock) == ('EXPIRED', 'EXPIRED', 8))
        require(events == [('UNPAID', '0'), ('EXPIRED', '1')])
        require(logs == reserve + [('RELEASE', '6', '2', '8', '1')])
        require(not payments and not refunds)


def prepare_return(buyer, seller, oid, gid):
    buyer.pay(gid)
    path = f'/api/merchant/orders/{oid}'
    seller.check(path + '/ship', dict(trackingNo='SHIP-12'), 'PUT')
    seller.check('/api/merchant/return-address',
                 dict(recipient='测试售后', phone='13800000000', location='测试路 2 号'), 'PUT')
    key = str(uuid4())
    buyer.check(f'{ORDERS}/{oid}/returns', dict(reason='双实例验收', requestId=key), 'PUT')
    detail, = buyer.check(f'{ORDERS}?orderId={oid}')
    rid = int(detail['returnRequest']['returnId'])
    suffix = f'/returns/{rid}'
    seller.check(path + suffix + '/review', dict(decision='APPROVED'), 'PUT')
    buyer.check(f'{ORDERS}/{oid}{suffix}/shipment', dict(carrier='测试快递', trackingNo='BACK-12'), 'PUT')
    seller.check(path + suffix + '/receipt', {}, 'PUT')
    return f"""UPDATE order_return SET deadline_at=NOW(6)+INTERVAL 2 SECOND
            WHERE return_id={rid} AND order_id={oid} AND request_id=UUID_TO_BIN('{key}')
              AND status='RECEIVED' AND received_at IS NOT NULL AND deadline_at>NOW(6)"""


def exercise(query, buyer, seller, refund):
    pid = int(product(seller, '调度验收', 1, 8))
    uid = int(buyer.check('/api/me')['userId'])
    key = str(uuid4())
    receipt = buyer.check('/api/orders', dict(**buyer.delivery(), productId=pid, quantity=2,
                                              confirmedPrice=1, requestId=key))
    oid, gid = int(receipt['orderId']), int(receipt['groupId'])
    group = f"group_id={gid} AND user_id={uid} AND request_id=UUID_TO_BIN('{key}')"
    where = f"o.order_id={oid} AND o.user_id={uid} AND o.group_id={gid}"
    require(query(f"""SELECT 1 FROM sales_order o JOIN order_item i ON o.order_id=i.order_id
                  WHERE {where} AND o.order_status='UNPAID' AND i.product_id={pid}
                    AND i.quantity=2 AND i.sale_price=1
                    AND EXISTS (SELECT 1 FROM checkout_group WHERE {group} AND pay_status='UNPAID')""")
            == [('1',)])
    if refund:
        shift = prepare_return(buyer, seller, oid, gid)
        elapsed = compete(query, 'sales_order', oid, shift)
        require(query(f"""SELECT status,auto_refunded_at IS NOT NULL FROM order_return
                      WHERE order_id={oid}""") == [('AUTO_REFUNDED', '1')])
    else:
        shift = f"""UPDATE checkout_group SET expires_at=NOW(6)+INTERVAL 2 SECOND
                    WHERE {group} AND pay_status='UNPAID' AND expires_at>NOW(6)"""
        elapsed = compete(query, 'checkout_group', gid, shift)
    (pay, state, stock), = query(f"""
        SELECT g.pay_status, o.order_status, p.stock_qty
        FROM sales_order o JOIN checkout_group g ON o.group_id=g.group_id
        JOIN order_item i ON o.order_id=i.order_id JOIN product p ON p.product_id=i.product_id
        WHERE {where} AND i.product_id={pid}""")
    events = query(f'SELECT to_status,actor_id IS NULL FROM order_status_log WHERE order_id={oid} ORDER BY event_id')
    ledger = query(f"""SELECT IF(product_id={pid},change_type,'WRONG_PRODUCT'),
                          before_qty,delta,after_qty,actor_id IS NULL
                   FROM stock_log WHERE order_id={oid} ORDER BY log_id""")
    payments = query(f'SELECT paid_amount FROM payment_record WHERE group_id={gid}')
    refunds = query(f'SELECT refund_type,refund_amount FROM v_refund_settlement WHERE order_id={oid}')
    verify_result(refund, pay, state, int(stock), events, ledger, payments, refunds)
    return dict(waiters=2, elapsed_ms=elapsed, final_stock=int(stock), payments=len(payments),
                refunds=len(refunds), releases=sum(row[0] == 'RELEASE' for row in ledger))


def main(argv=None):
    phase = 'target'
    try:
        args = options(argv)
        cmd, port = command(args)
        with mysql_session(cmd) as query:
            (actual, version, _, schemas, lab), = query(IDENTITY.rstrip(';'))
            require(int(actual) == port and version.startswith('8.4.') and schemas == lab == '1')
            require(query('SELECT @@performance_schema; SELECT thread_id FROM performance_schema.data_locks LIMIT 0')
                    == [('1',)])
            phase = 'nodes'
            prove_nodes(query, (args.port, args.peer), 'jobs' + uuid4().hex)
            phase = 'fixture'
            buyer, seller = new_user(args.port), store(args.peer)
            phase = 'expiration'
            expiry = exercise(query, buyer, seller, False)
            phase = 'return'
            refund = exercise(query, buyer, seller, True)
        print(json.dumps(dict(passed=True, expiration=expiry, auto_refund=refund)))
        return 0
    except Exception:
        print(json.dumps(dict(passed=False, phase=phase)))
        return 1


if __name__ == '__main__':
    sys.exit(main())
