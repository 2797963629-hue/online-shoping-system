"""GG-002：仅在独占的隔离实例测试付款与定时关单，保留合成交易供复核。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from queue import Empty, Queue
import shutil
import subprocess
from threading import Thread
from time import monotonic, sleep
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, ORDERS, Session, new_user, product, store
    from .test_events import Stream
else:
    from helpers import CART, CHECKOUT, ORDERS, Session, new_user, product, store
    from test_events import Stream

ROOT = Path(__file__).resolve().parents[2]


@contextmanager
def mysql_session(command):
    """同一连接持锁、查询等待者并放锁。关闭连接时未提交的测试事务自动回滚。"""
    with subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          encoding='utf-8') as client:
        lines = Queue()

        def read():
            try:
                for line in client.stdout:
                    lines.put(line.rstrip('\r\n'))
            finally:
                lines.put(None)

        Thread(target=read, daemon=True).start()

        def query(sql):
            client.stdin.write(sql + ";\nSELECT 'end_of_query';\n")
            client.stdin.flush()
            rows = []
            while True:
                try:
                    line = lines.get(timeout=10)
                except Empty:
                    raise TimeoutError('MySQL 会话未及时返回，请检查客户端和行锁') from None
                if line is None:
                    raise RuntimeError('MySQL 会话提前结束，请检查上方错误和监测权限')
                if line == 'end_of_query':
                    return rows
                rows.append(tuple(line.split('\t')))

        try:
            yield query
        finally:
            client.stdin.close()
            try:
                client.wait(timeout=5)
            except subprocess.TimeoutExpired:
                client.kill()


def wait_for_lock(query, gid, count, overdue):
    # 只数本组主键上的等待，不把其他事务、已授予的锁或调度时差当成竞争证据。
    end = monotonic() + 15
    while monotonic() < end:
        rows = query(f"""
            SELECT COUNT(DISTINCT thread_id) FROM performance_schema.data_locks
            WHERE object_schema='shopping_lab' AND object_name='checkout_group'
              AND index_name='PRIMARY' AND lock_status='WAITING' AND lock_data='{gid}'""")
        if rows == [(str(count),)]:
            due = query(f'SELECT expires_at<=NOW(6) FROM checkout_group WHERE group_id={gid}')
            assert due == [(str(int(overdue)),)], f'组 {gid} 等锁时未处于预期的截止时间一侧'
            return
        sleep(.08)
    raise AssertionError(f'组 {gid} 未观察到 {count} 个等待者，最后为 {rows}，请检查定时任务及监测权限')


def compete(query, gid, where, pay, quiet, retry):
    def lock():
        assert query(f'START TRANSACTION; SELECT pay_status FROM checkout_group WHERE {where} FOR UPDATE') == [
            ('UNPAID',)]

    # 先提交缩短后的期限，让定时任务可以发现该组；再阻塞所有状态变更。
    assert query(f'UPDATE checkout_group SET expires_at=NOW(6)+INTERVAL 4 SECOND '
                 f'WHERE {where}; SELECT ROW_COUNT()') == [('1',)]
    with ThreadPoolExecutor(1) as pool:
        lock()
        try:
            if retry:
                # 首次扫描读到过期候选，排队期间将本组截止时间后移，迫使任务拿锁后复核。
                wait_for_lock(query, gid, 1, True)
                assert query(f'UPDATE checkout_group SET expires_at=NOW(6)+INTERVAL 3 SECOND '
                             f'WHERE {where}; SELECT ROW_COUNT(); COMMIT') == [('1',)]
                wait_for_lock(query, gid, 0, False)
                lock()
                quiet()
                # 再次入队前没有付款或取消请求，证明是调度器重新扫描并处理。
                wait_for_lock(query, gid, 1, True)
            else:
                pending = pool.submit(pay)
                wait_for_lock(query, gid, 1, False)
                wait_for_lock(query, gid, 2, True)
                assert not pending.done(), '付款在释放行锁前已经返回'
            quiet()
        finally:
            query('ROLLBACK')  # 只放锁，缩短期限已在前一个事务中提交
        if not retry:
            assert pending.result(timeout=10) == 409, '等锁跨过截止时间后仍能付款'


def reconcile(query, buyer, request_id, receipt, quantities, paid):
    gid = int(receipt['groupId'])
    payment = query(f'SELECT paid_amount FROM payment_record WHERE group_id={gid}')
    assert payment == ([('35.50',)] if paid else []), (gid, payment)
    result = buyer.check(f'{CHECKOUT}/{request_id}')
    assert result['groupId'] == gid and result['totalAmount'] == 35.5
    assert len(result['orders']) == 2
    assert {o['orderId'] for o in result['orders']} == {o['orderId'] for o in receipt['orders']}
    state = 'TO_SHIP' if paid else 'EXPIRED'
    for order in result['orders']:
        oid = int(order['orderId'])
        assert order['payStatus'] == ('PAID' if paid else 'EXPIRED') and order['orderStatus'] == state
        assert (order['paidAt'] is not None) == paid
        events = buyer.check(f'{ORDERS}/{oid}/events')
        assert [e['toStatus'] for e in events] == ['UNPAID', state], (oid, state)
        item, = order['items']
        pid = int(item['productId'])
        qty = quantities[pid]
        assert item['quantity'] == qty
        assert buyer.check(f'/products/{pid}')['stockQty'] == (8 - qty if paid else 8)
        logs = query(f"""
            SELECT product_id,change_type,before_qty,delta,after_qty,actor_id IS NULL
            FROM stock_log WHERE order_id={oid} ORDER BY log_id""")
        expected = [(str(pid), 'RESERVE', '8', str(-qty), str(8 - qty), '0')]
        if not paid:
            expected.append((str(pid), 'RELEASE', str(8 - qty), str(qty), '8', '1'))
        assert logs == expected, (oid, logs)


def verify(port, query):
    assert query('SELECT @@performance_schema; SELECT thread_id FROM performance_schema.data_locks LIMIT 0') == [
        ('1',)], '需要开启 Performance Schema 并授权读取 data_locks'
    buyer = new_user(port)
    uid = int(buyer.check('/api/me')['userId'])
    assert buyer.user.startswith('test_') and buyer.user[5:].isalnum()
    if query(f"SELECT user_id FROM user_account WHERE login_name='{buyer.user}'") != [(str(uid),)]:
        raise SystemExit('HTTP 服务与核验库不一致，已停止创建交易')
    sellers = [store(port), store(port)]
    admin = Session(port, 'shop_admin')
    address = buyer.delivery()
    for scenario in ('到期前付款', '到期后付款', '付款等锁跨截止时间', '关单复核及重试'):
        items = [dict(productId=product(shop, '到期验收', price, 8), quantity=qty, confirmedPrice=price)
                 for shop, price, qty in zip(sellers, (12.5, 3.5), (2, 3))]
        quantities = {i['productId']: i['quantity'] for i in items}
        for pid, qty in quantities.items():
            buyer.check(f'{CART}/{pid}', dict(quantity=qty))
        request_id = str(uuid4())
        receipt = buyer.check(CHECKOUT, dict(**address, requestId=request_id, items=items))
        gid = int(receipt['groupId'])
        orders = receipt['orders']
        assert receipt['totalAmount'] == 35.5 and len(orders) == len({o['shopId'] for o in orders}) == 2
        assert all(o['orderStatus'] == o['payStatus'] == 'UNPAID' for o in orders)
        assert {o['items'][0]['productId'] for o in orders} == set(quantities)
        where = (f"group_id={gid} AND user_id={uid} AND request_id=UUID_TO_BIN('{request_id}') "
                 "AND pay_status='UNPAID'")
        assert query(f'SELECT expires_at>NOW(6) FROM checkout_group WHERE {where}') == [('1',)]
        path = f'/api/me/groups/{gid}'

        def pay():
            return buyer.send(path + '/pay', {}, 'PUT')[0]

        with ExitStack() as stack:
            def subscribe(session, scope):
                return stack.enter_context(closing(Stream(session, scope)))

            customer = subscribe(buyer, 'customer')
            shops = [subscribe(shop, 'merchant') for shop in sellers]
            platform = subscribe(admin, 'admin')
            catalog = subscribe(buyer, 'catalog')

            def quiet():
                for stream in (customer, *shops, platform, catalog):
                    assert stream.inbox.empty(), f'{scenario} 结算组 {gid} 收到额外或提前通知'

            paid = scenario == '到期前付款'
            if paid:
                assert pay() == 204
            elif scenario == '到期后付款':
                assert query(f'UPDATE checkout_group SET expires_at=NOW(6) WHERE {where}; '
                             'SELECT ROW_COUNT()') == [('1',)]
                assert pay() == 409
            else:
                compete(query, gid, where, pay, quiet, scenario == '关单复核及重试')
            customer.expect('orders')
            for shop in shops:
                shop.expect('orders' if paid else 'orders products')
            platform.expect('orders' if paid else 'products')
            if not paid:
                catalog.expect('catalog')
            assert pay() == (204 if paid else 409)
            assert buyer.send(path + '/cancel', {}, 'PUT')[0] == 409
            reconcile(query, buyer, request_id, receipt, quantities, paid)
            sleep(.15)
            quiet()
        print(f'通过　{scenario}，结算组 {gid}，两店订单、付款、库存、流水和通知一致', flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--compose', action='store_true')
    source.add_argument('--client-config', type=Path)
    args = parser.parse_args()
    if not (args.isolated_test_db and 0 < args.port < 65536 and __debug__):
        parser.error('需要独立服务端口、--isolated-test-db 和未关闭断言的 Python')
    options = ['--batch', '--raw', '--skip-column-names', '--unbuffered', '--skip-reconnect',
               '--default-character-set=utf8mb4', '--database=shopping_lab']
    if args.compose:
        command = ['docker', 'compose', 'exec', '-T', 'db', 'sh', '-ec',
                   'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot "$@"', 'mysql', *options]
    else:
        if not args.mysql or not args.client_config.is_file():
            parser.error('需要 MySQL 客户端及其配置文件')
        command = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
                   '--protocol=TCP', '--host=127.0.0.1', *options]
    with mysql_session(command) as query:
        verify(args.port, query)


if __name__ == '__main__':
    main()
