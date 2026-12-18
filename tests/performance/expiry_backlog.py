"""GG-008 在独占的临时实例生成同一截止时间的订单，测量关单积压并核对释放。"""
import argparse
from json import dumps
from math import ceil
from pathlib import Path
import shutil
import sys
from time import monotonic, sleep
from uuid import uuid4

from catalog_probe import sql

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import new_user, product, store
from test_payment_expiry import mysql_session


def prepare(args):
    buyer = new_user(args.port)
    uid = int(buyer.check('/api/me')['userId'])
    # 先交叉核对本次随机账号，避免调整另一实例中碰巧同号的结算组。
    assert sql(args, f'SELECT login_name FROM user_account WHERE user_id={uid}') == buyer.user
    address = buyer.delivery()
    pid = int(product(store(args.port), '关单积压样本', 1, args.groups))
    groups = set()
    for _ in range(args.groups):
        order = buyer.check('/api/orders', dict(**address, productId=pid, quantity=1,
                                                confirmedPrice=1, expectedUserId=uid, requestId=str(uuid4())))
        assert order['payStatus'] == 'UNPAID' and order['productId'] == pid
        groups.add(int(order['groupId']))
    assert len(groups) == args.groups
    return uid, pid, ','.join(map(str, sorted(groups)))


def measure(args, query, uid, pid, ids):
    n = args.groups
    where = f'user_id={uid} AND group_id IN ({ids})'
    assert query(f'SELECT stock_qty FROM product WHERE product_id={pid}') == [('0',)]
    assert query(f"""UPDATE checkout_group SET expires_at=NOW(6)+INTERVAL {args.lead} SECOND
                     WHERE {where} AND pay_status='UNPAID' AND expires_at>NOW(6);
                     SELECT ROW_COUNT()""") == [(str(n),)]
    print(dumps(dict(armed=n, lead_seconds=args.lead)), flush=True)
    limit = monotonic() + args.lead + 60
    samples = []
    while True:
        row, = query(f"""
            SELECT TIMESTAMPDIFF(MICROSECOND, MIN(expires_at), NOW(6)) DIV 1000,
                   SUM(pay_status='UNPAID'), SUM(pay_status='EXPIRED')
            FROM checkout_group WHERE {where}""")
        elapsed, remaining, closed = map(int, row)
        assert closed + remaining == n
        if elapsed >= 0 and (not samples or samples[-1][1] != remaining):
            samples.append([elapsed, remaining])
        if remaining == 0:
            break
        if monotonic() > limit:
            raise AssertionError(f'关单超时，仍有 {remaining} 组未关闭')
        sleep(.1)

    # 统计实际状态日志和截止时间的差值，另报首次观测到全部提交的时间。
    rows = query(f"""
        SELECT g.group_id,TIMESTAMPDIFF(MICROSECOND,g.expires_at,e.created_at),
               (SELECT COUNT(*) FROM stock_log l WHERE l.order_id=o.order_id
                 AND l.product_id={pid} AND l.change_type='RESERVE' AND l.delta=-1),
               (SELECT COUNT(*) FROM stock_log l WHERE l.order_id=o.order_id
                 AND l.product_id={pid} AND l.change_type='RELEASE' AND l.delta=1 AND l.actor_id IS NULL)
        FROM checkout_group g JOIN sales_order o ON o.group_id=g.group_id
        JOIN order_status_log e ON e.order_id=o.order_id AND e.to_status='EXPIRED'
        WHERE g.user_id={uid} AND g.group_id IN ({ids}) AND g.pay_status='EXPIRED'
          AND o.order_status='EXPIRED' AND e.from_status='UNPAID' AND e.actor_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM payment_record p WHERE p.group_id=g.group_id)
        ORDER BY 2""")
    assert len(rows) == len({r[0] for r in rows}) == n
    assert all(r[2:] == ('1', '1') for r in rows)
    assert query(f'SELECT stock_qty FROM product WHERE product_id={pid}') == [(str(n),)]
    delays = [int(r[1]) / 1000 for r in rows]
    assert min(delays) >= 0
    passed = elapsed <= 10000
    print(dumps(dict(groups=n, p50_ms=delays[ceil(.5*n)-1], p95_ms=delays[ceil(.95*n)-1],
                     max_ms=delays[-1], drained_ms=elapsed, remaining_samples=samples,
                     released=n, paid=0, passed=passed)), flush=True)
    return passed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--groups', type=int, default=300)
    parser.add_argument('--lead', type=int, default=2, help='距到期秒数，停机恢复演练可适当增大')
    args = parser.parse_args()
    if not (__debug__ and args.isolated_test_db and args.mysql and args.client_config.is_file()
            and 1024 <= args.port <= 65535 and args.port != 8080
            and 1 <= args.groups <= 1000 and 1 <= args.lead <= 60):
        parser.error('只允许本机独立测试端口和可丢弃的 MySQL 实例')
    if int(sql(args, 'SELECT @@port')) == 3306:
        parser.error('拒绝默认数据库端口')
    command = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
               '--protocol=TCP', '--host=127.0.0.1', '--batch', '--raw', '-N', '--unbuffered',
               '--skip-reconnect', '--default-character-set=utf8mb4', 'shopping_lab']
    sample = prepare(args)
    with mysql_session(command) as query:
        if not measure(args, query, *sample):
            raise SystemExit('超过本轮 10 秒清空目标')


if __name__ == '__main__':
    main()
