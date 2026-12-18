"""在可丢弃的独立库压测公开浏览、登录混合操作和真实 SSE。保留用于触发补货的测试店铺和订单相关数据。"""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import uuid4

from catalog_probe import db_cost, fetch, fixture, sql
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import GOODS, product, store


def run(args, tag):
    # 先验证两个端口指向同一测试数据，再通过 HTTP 新建可补货的店铺。
    full = fetch(args.port, '/products?keyword=' + tag)[0]
    assert len(full) == 1000 and all(p['productName'].startswith(tag) for p in full)
    if args.customers:
        owner = store(args.port)
        item = product(owner, "混合负载测试", 1, args.users)
    if args.storefront:
        # 单独的补货商品也在关键词结果中。1 → 2 不改变有货优先的顺序。
        trigger = product(owner, tag + ' 容量测试补货', 1, 1)
        full = fetch(args.port, '/products?keyword=' + tag)[0]
        assert len(full) == 1001 and any(p['productId'] == trigger and p['stockQty'] == 1 for p in full)
    elif args.streams and not args.customers:
        owner = store(args.port)
        trigger = product(owner, '容量测试补货', 1, 1)
    ordered = sorted(full, key=lambda p: (p['stockQty'] == 0, p['productId']))
    ids = [p['productId'] for p in ordered]
    # 生成样本使用直接 SQL。先预热，确认应用可以看到这个批次。
    categories = fetch(args.port, '/products/categories')[0]
    for _ in range(2):
        for page in (1, 21, 42):
            assert fetch(args.port, f'/products/page?keyword={tag}&page={page}')[0]['total'] == len(ids)
    config = dict(port=args.port, users=args.users, seconds=args.seconds, rps=args.rps,
                  keyword=tag, ids=ids, streams=args.streams, burst=args.burst, combined=args.combined,
                  storefront=args.storefront, categoryIds=[c['categoryId'] for c in categories])
    if args.customers:
        config['productId'] = item
    if args.storefront:
        config['triggerId'] = trigger
    driver = Path(__file__).with_name('customer_load.cjs' if args.customers else 'catalog_load.cjs')
    before = db_cost(args)
    ok = False
    changes = 0
    with subprocess.Popen(['node', str(driver)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding='utf8') as child:
        try:
            child.stdin.write(json.dumps(config))
            child.stdin.close()
            for line in child.stdout:
                event = json.loads(line)
                print(line.strip(), flush=True)
                if event.get('phase') == 'change':
                    changes += 1
                    assert changes == 1
                    owner.check(f'{GOODS}/{trigger}/stock', dict(requestId=str(uuid4()), delta=1))
                if 'passed' in event:
                    ok = event['passed']
        finally:
            if child.poll() is None:
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
    calls, rows, timer = [a-b for a,b in zip(db_cost(args), before)]
    print(json.dumps(dict(db_queries=calls, rows_examined=rows, db_ms=round(timer/1e9, 2))), flush=True)
    passed = ok and child.returncode == 0 and (not args.storefront or changes == 1)
    if args.customers:
        buyers = args.users // 20
        expected = [buyers, buyers, buyers, args.users-buyers, args.users//5]
        counts = sql(args, f"""
            SELECT COUNT(DISTINCT o.user_id), COUNT(DISTINCT p.group_id), COUNT(*)
            FROM stock_log l JOIN sales_order o ON l.order_id=o.order_id
            JOIN payment_record p ON p.group_id=o.group_id
            WHERE l.product_id={item} AND l.change_type='RESERVE' AND l.delta=-1
              AND p.paid_amount=1 AND o.order_status='TO_SHIP';
            SELECT stock_qty FROM product WHERE product_id={item};
            SELECT COUNT(*) FROM cart_item WHERE product_id={item} AND quantity=1;
        """)
        actual = list(map(int, counts.split()))
        reconciled = actual == expected
        passed = passed and reconciled
        print(json.dumps(dict(phase='reconciliation', buyers_payments_reserves_stock_carts=actual,
                              expected=expected, actual=actual, reconciled=reconciled, passed=passed)), flush=True)
    return passed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--users', type=int, default=10000)
    parser.add_argument('--rps', type=int, default=1000)
    parser.add_argument('--seconds', type=int, default=60)
    parser.add_argument('--streams', action='store_true', help='每个用户保持一条 SSE，匿名订阅目录或登录订阅私有通知')
    parser.add_argument('--burst', action='store_true', help='补货后每条 SSE 追加列表和分类两次回查')
    parser.add_argument('--combined', action='store_true', help='使用新版广播回读，一次请求校验列表和分类')
    parser.add_argument('--customers', action='store_true', help='通过真实注册建立独立会话，每人发起六个请求')
    parser.add_argument('--storefront', action='store_true',
                        help='配合 --customers --streams，每人用一条连接接收私有通知及目录变更，持续合并回读')
    args = parser.parse_args()
    if args.storefront and not (args.customers and args.streams):
        parser.error('--storefront 需要同时指定 --customers 和 --streams。')
    if args.customers and (args.users % 20 or args.burst or args.seconds != 60 or args.rps != args.users//10):
        parser.error('混合场景固定六轮、每轮 10 秒。人数是 20 的倍数，rps 为人数的十分之一，不能使用 --burst。')
    if not (args.isolated_test_db and __debug__ and args.mysql and shutil.which('node')
            and args.client_config.is_file() and 1024 <= args.port <= 65535 and args.port != 8080
            and 1 <= args.users <= 10000 and 1 <= args.rps <= 5000 and 5 <= args.seconds <= 300
            and (not args.combined or args.burst)
            and (not args.burst or args.streams) and (not args.streams or args.seconds >= 20)):
        parser.error('仅限本机独立测试环境。检查端口、Node、MySQL、参数范围和 Python 断言。')
    if int(sql(args, 'SELECT @@port')) == 3306:
        parser.error('请使用非默认端口的独立库')
    with fixture(args, 1000) as tag:
        if not run(args, tag):
            raise SystemExit('未达到容量门槛，请检查上方输出')


if __name__ == '__main__':
    main()
