"""在可丢弃的独立库压测公开浏览、登录混合操作和真实 SSE。保留用于触发补货的测试店铺和订单相关数据。"""
import argparse
from contextlib import ExitStack, redirect_stdout
from hashlib import sha256
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from uuid import UUID, uuid4

from catalog_probe import db_cost, fetch, fixture, sql
from split_preflight import preflight, PreflightError
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import GOODS, product, store


def initial_stock(args):
    # 半小时共售出人数的 1.5 倍。将交易商品的初始库存翻倍，保留与 15 分钟档相同的 25% 余量。
    return args.users * (2 if args.seconds == 1800 else 1)


def reconcile(args, item, receipt_proofs):
    """同一批买家每分钟各一单，购物车每人每分钟增加一件。只输出汇总差异。"""
    repeats = args.seconds // 60
    buyers = args.users // 20
    orders = buyers * repeats
    expected = [buyers, orders, orders, initial_stock(args) - orders, args.users // 5]
    rows = sql(args, f"""
        SELECT (SELECT stock_qty FROM product WHERE product_id={item}),
               (SELECT COUNT(*) FROM stock_log WHERE product_id={item} AND change_type='RESERVE'),
               COUNT(CASE WHEN quantity={repeats} THEN 1 END),
               COUNT(CASE WHEN quantity<>{repeats} THEN 1 END)
        FROM cart_item WHERE product_id={item};
        SELECT COUNT(*),
               COUNT(DISTINCT CASE WHEN g.user_id=o.user_id AND g.pay_status='PAID'
                   AND p.paid_amount=1 AND o.order_status='TO_SHIP' AND i.quantity=1 AND i.sale_price=1
                   THEN p.group_id END),
               COUNT(l.log_id)
        FROM order_item i JOIN sales_order o ON o.order_id=i.order_id
        JOIN checkout_group g ON g.group_id=o.group_id
        LEFT JOIN payment_record p ON p.group_id=o.group_id
        LEFT JOIN stock_log l ON l.order_id=o.order_id AND l.product_id=i.product_id
            AND l.shop_id=o.shop_id AND l.actor_id=o.user_id AND l.change_type='RESERVE' AND l.delta=-1
        WHERE i.product_id={item} GROUP BY o.user_id;
    """).splitlines()
    stock, reserve_rows, carts, invalid_carts = map(int, rows[0].split())
    per_buyer = [tuple(map(int, row.split())) for row in rows[1:]]
    invalid_buyers = sum(counts != (repeats, repeats, repeats) for counts in per_buyer)
    actual = [len(per_buyer), sum(row[1] for row in per_buyer), sum(row[2] for row in per_buyer),
              stock, carts]
    # 订单与结算组共用同一请求号和买家。每笔摘要比对四个字段，不把原始标识写入日志。
    receipts = sql(args, f"""
        SELECT LOWER(BIN_TO_UUID(o.request_id)), o.user_id, o.order_id, o.group_id
        FROM order_item i JOIN sales_order o ON o.order_id=i.order_id
        JOIN checkout_group g ON g.group_id=o.group_id
        WHERE i.product_id={item} AND g.source='DIRECT'
            AND g.request_id=o.request_id AND g.user_id=o.user_id;
    """).splitlines()
    db_proofs = [sha256(':'.join(row.split()).encode('ascii')).hexdigest() for row in receipts]
    receipts_match = (len(db_proofs) == orders and len(set(receipt_proofs)) == orders
                      and sorted(db_proofs) == sorted(receipt_proofs))
    return dict(phase='reconciliation', buyers_payments_reserves_stock_carts=actual,
                expected=expected, actual=actual, invalid_buyers=invalid_buyers, invalid_carts=invalid_carts,
                reserve_rows=reserve_rows, receipt_rows=len(receipts), receipts_match=receipts_match,
                reconciled=receipts_match and actual == expected and reserve_rows == orders
                and not invalid_buyers and not invalid_carts)


class SellerSetup:
    """Keep the actual restock session alive during slow customer registration."""
    def __init__(self, seller):
        self.seller = seller
        self.reads = 0
        self.finished = False

    def observe(self, event):
        if self.finished:
            return
        if 'setup_seconds' in event:
            event['sellerKeepAliveProfiles'] = self.reads
            self.finished = True
        elif event.keys() == {'accounts'}:
            if self.seller.check('/api/me').get('loginName') != self.seller.user:
                raise ValueError('seller session changed during setup')
            self.reads += 1


def audience(users, ids, trigger, item):
    """Derive the two denominators from the fixture before any SSE events."""
    pages = (len(ids) + 23) // 24
    initial = ids.index(trigger) // 24
    followup = ids.index(item) // 24
    # User zero always watches the restock page, even when it is not page one.
    def count(target):
        return int(initial == target) + sum(i % pages == target for i in range(1, users))
    return dict(initialRequired=count(initial), followupRequired=count(followup))


def final_catalog(args, tag, ids, item, trigger, stock):
    """After the timed run compare the public page with reconciled stock."""
    for index in sorted({ids.index(item) // 24, ids.index(trigger) // 24}):
        path = f'/products/page?keyword={tag}&page={index+1}&includeCategories=true'
        page = fetch(args.port, path, app_host=args.app_host)[0]
        rows = page['items']
        expected = {trigger: 2, item: stock}
        if (page['page'] != index + 1 or page['total'] != len(ids)
                or [r['productId'] for r in rows] != ids[index*24:(index+1)*24]
                or any(r['stockQty'] != expected[r['productId']] for r in rows if r['productId'] in expected)):
            return False
    return True


def run(args, tag):
    # 先验证两个端口指向同一测试数据，再通过 HTTP 新建可补货的店铺。
    if not tag.isascii() or not tag.isalnum():
        raise ValueError('测试批次标识无效')
    fixture_ids = set(map(int, sql(args, f"""
        SELECT product_id FROM v_active_product WHERE product_name LIKE '{tag} %';
    """).split()))
    target = dict(app_host=args.app_host) if getattr(args, 'app_host', None) else {}
    full = fetch(args.port, '/products?keyword=' + tag, **target)[0]
    if (len(fixture_ids) != 1000 or len(full) != 1000 or {p['productId'] for p in full} != fixture_ids
            or not all(p['productName'].startswith(tag + ' ') for p in full)):
        raise ValueError('应用与测试库中的本批商品不一致，已停止 HTTP 写入')
    precise = getattr(args, 'precise', False)
    if args.customers:
        owner = store(args.port, **target)
        name = tag + ' 混合负载测试' if precise else '混合负载测试'
        item = product(owner, name, 1, initial_stock(args))
    if args.storefront:
        # 单独的补货商品也在关键词结果中。1 → 2 不改变有货优先的顺序。
        trigger = product(owner, tag + ' 容量测试补货', 1, 1)
        full = fetch(args.port, '/products?keyword=' + tag, **target)[0]
        assert len(full) == (1002 if precise else 1001) and any(p['productId'] == trigger and p['stockQty'] == 1 for p in full)
    elif args.streams and not args.customers:
        owner = store(args.port)
        trigger = product(owner, '容量测试补货', 1, 1)
    ordered = sorted(full, key=lambda p: (p['stockQty'] == 0, p['productId']))
    ids = [p['productId'] for p in ordered]
    # 生成样本使用直接 SQL。先预热，确认应用可以看到这个批次。
    categories = fetch(args.port, '/products/categories', **target)[0]
    for _ in range(2):
        for page in (1, 21, 42):
            assert fetch(args.port, f'/products/page?keyword={tag}&page={page}', **target)[0]['total'] == len(ids)
    config = dict(port=args.port, users=args.users, seconds=args.seconds, rps=args.rps,
                  keyword=tag, ids=ids, streams=args.streams, burst=args.burst, combined=args.combined,
                  storefront=args.storefront, categoryIds=[c['categoryId'] for c in categories])
    if getattr(args, 'isolate', False):
        config['isolate'] = True
    if precise:
        assert ids[800:802] == [item, trigger] and len(set(ids)) == len(ids)
        required = audience(args.users, ids, trigger, item)
        config['precise'] = True
    if args.customers:
        config['productId'] = item
        if target:
            config['appHost'] = args.app_host
    if args.storefront:
        config['triggerId'] = trigger
        config['stagger'] = args.stagger
    driver = Path(__file__).with_name('customer_load.cjs' if args.customers else 'catalog_load.cjs')
    before = db_cost(args)
    ok = False
    changes = 0
    receipt_proofs = []
    seller_setup = (SellerSetup(owner) if target and args.storefront and
                    os.environ.get('GOUGO_SPLIT_SETUP') == '1' else None)
    with subprocess.Popen(['node', str(driver)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding='utf8') as child:
        try:
            child.stdin.write(json.dumps(config))
            child.stdin.close()
            for line in child.stdout:
                event = json.loads(line)
                if seller_setup is not None:
                    seller_setup.observe(event)
                if 'receiptProofs' in event:
                    receipt_proofs = event.pop('receiptProofs')
                if precise and event.get('phase') == 'change':
                    event.update(required)
                print(json.dumps(event), flush=True)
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
        result = reconcile(args, item, receipt_proofs)
        if precise:
            result['finalCatalog'] = final_catalog(args, tag, ids, item, trigger, result['actual'][3])
            passed = passed and result['finalCatalog']
        passed = passed and result['reconciled']
        print(json.dumps(dict(result, passed=passed)), flush=True)
    return passed


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--app-host', help='仅 --customers，应用机 RFC 1918 IPv4，必须与 SSH 对端相同')
    parser.add_argument('--ssh-pid', type=int, help='直连时必填，转发数据库的 SSH 进程号')
    parser.add_argument('--server-uuid', type=UUID, help='直连时必填，独立取得的 MySQL server_uuid')
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--users', type=int, default=10000)
    parser.add_argument('--rps', type=int, default=1000)
    parser.add_argument('--seconds', type=int, default=60)
    parser.add_argument('--streams', action='store_true', help='每个用户保持一条 SSE，匿名订阅目录或登录订阅私有通知')
    parser.add_argument('--burst', action='store_true', help='补货后每条 SSE 追加列表和分类两次回查')
    parser.add_argument('--combined', action='store_true', help='使用新版广播回读，一次请求校验列表和分类')
    parser.add_argument('--customers', action='store_true', help='通过真实注册建立独立会话，每人每分钟发起六个请求')
    parser.add_argument('--storefront', action='store_true',
                        help='配合 --customers --streams，单连接接收私有通知及目录变更，支持 60、180、900 或 1800 秒')
    parser.add_argument('--stagger', choices=('legacy', 'candidate'),
                        help='组合场景目录回查错峰，legacy 为 120–2919 ms，默认 candidate 为 120–599 ms')
    parser.add_argument('--isolate', action='store_true', help='私网万人场分离基础与回查名额')
    parser.add_argument('--precise', action='store_true', help='私网万人场按当前页筛选库存通知')
    args = parser.parse_args()
    if (args.precise or args.isolate) and not (args.isolate and args.app_host and args.users == 10000
                                              and args.storefront and args.stagger != 'legacy'
                                              and args.seconds in (180, 900, 1800)):
        parser.error('精准或隔离模式仅用于启用隔离的私网万人组合场。')
    if args.storefront and not (args.customers and args.streams):
        parser.error('--storefront 需要同时指定 --customers 和 --streams。')
    if args.storefront:
        args.stagger = args.stagger or 'candidate'
    elif args.stagger:
        parser.error('--stagger 仅用于 --storefront。')
    durations = (60, 180, 900, 1800) if args.storefront else (60,)
    if args.customers and (args.users % 20 or args.burst or args.seconds not in durations or args.rps != args.users//10):
        parser.error('混合场景固定每分钟六轮，默认 60 秒，--storefront 可选 180、900 或 1800 秒。'
                     '人数是 20 的倍数，rps 为人数的十分之一，不能使用 --burst。')
    if not (args.isolated_test_db and __debug__ and args.mysql and shutil.which('node')
            and args.client_config.is_file() and 1024 <= args.port <= 65535 and args.port != 8080
            and 1 <= args.users <= 10000 and 1 <= args.rps <= 5000
            and 5 <= args.seconds <= (max(durations) if args.storefront else 300)
            and (not args.combined or args.burst)
            and (not args.burst or args.streams) and (not args.streams or args.seconds >= 20)):
        parser.error('仅限独立测试环境。检查端口、Node、MySQL、参数范围和 Python 断言。')
    if args.app_host is not None:
        if not args.customers:
            parser.error('--app-host 仅用于 --customers。')
        try:
            args.verified_db = preflight(args)
        except PreflightError as error:
            parser.error(f'私网直连预检失败，停止于 {error}。')
    elif args.ssh_pid is not None or args.server_uuid is not None:
        parser.error('直连参数 --app-host、--ssh-pid、--server-uuid 必须同时指定。')
    if int(sql(args, 'SELECT @@port')) == 3306:
        parser.error('请使用非默认端口的独立库')
    with ExitStack() as stack:
        # catalog_probe 的准备日志含随机查询词。这里只转发样本规模，清理仍由原上下文执行。
        with redirect_stdout(StringIO()) as output:
            tag = stack.enter_context(fixture(args, 1000))
        setup = json.loads(output.getvalue())
        print(json.dumps({k: setup[k] for k in ('visible', 'inserted', 'image_storage_bytes')}), flush=True)
        if not run(args, tag):
            raise SystemExit('未达到容量门槛，请检查上方输出')


if __name__ == '__main__':
    main()
