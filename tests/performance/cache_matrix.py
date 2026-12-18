"""GG-029 仅限本机隔离实例的公开目录对比，每次运行一种缓存配置。"""
from argparse import ArgumentParser
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from configparser import ConfigParser
from contextlib import closing, redirect_stdout
from http.client import HTTPConnection, HTTPException
from io import StringIO
import json
from math import ceil
from pathlib import Path
import shutil
import subprocess
import sys
from threading import local
from time import perf_counter, sleep
from unittest.mock import patch
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler

import catalog_probe

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import Session

WORKERS = 8
METRICS = '/api/admin/cache-metrics'
COUNTERS = ('l1Hits l1Misses l1Evictions l1Coalesced l2Hits l2Misses l2Errors '
            'dbLoads invalidations').split()


def ports(http, config, isolated):
    client = ConfigParser(interpolation=None)
    client.read_string(config)
    port = client.getint('client', 'port', fallback=0)
    if not (__debug__ and isolated and 1024 <= http <= 65535 and 1024 <= port <= 65535
            and len({http, port, 8080, 3306}) == 4):
        raise ValueError('仅限显式隔离端口')
    return port


def sql(args, statement):
    # 在连接之前锁定本机和非默认端口，禁止透传 mysql 的错误与命令参数。
    cmd = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
           '--protocol=TCP', '--host=127.0.0.1', f'--port={args.db_port}', '--batch', '--raw',
           '-N', '--default-character-set=utf8mb4', 'shopping_lab']
    return subprocess.run(cmd, input=statement, capture_output=True, encoding='utf-8',
                          timeout=60, check=True).stdout.strip()


def reference(args, tag):
    rows = sql(args, f"""SELECT JSON_OBJECT('productId',product_id,'productName',product_name,
        'categoryId',category_id,'categoryName',category_name,'stockQty',stock_qty,
        'shopId',shop_id,'shopName',shop_name,'unitPrice',unit_price,
        'editVersion',edit_version,'hasImage',has_image+0)
        FROM v_active_product WHERE product_name LIKE '{tag} %' ORDER BY product_id""")
    categories = sql(args, """SELECT JSON_OBJECT('categoryId',category_id,
        'categoryName',category_name) FROM category
        WHERE category_id IN (SELECT category_id FROM v_active_product) ORDER BY category_id""")
    items = [json.loads(line) for line in rows.splitlines()]
    for item in items:
        item['hasImage'] = bool(item['hasImage'])
    return items, [json.loads(line) for line in categories.splitlines()]


def get(conn, path):
    conn.request('GET', path)
    response = conn.getresponse()
    raw = response.read()
    if response.status != 200:
        raise HTTPException()
    return json.loads(raw)


def workload(tag, rows, categories):
    category = '/products/categories'
    expected = {category: categories}
    pages, details = [], []
    for sort, count, filters in [('stock', 42, {}), ('low', 42, {}), ('high', 32, {}),
                                 ('low', 12, dict(categoryId=20, inStock=1))]:
        items = [p for p in rows if not filters or (p['categoryId'] == 20 and p['stockQty'] > 0)]
        items.sort(key=lambda p: ((p['stockQty'] == 0) if sort == 'stock' else
                                 p['unitPrice'] * (1 if sort == 'low' else -1), p['productId']))
        for index in range(count):
            path = '/products/page?' + urlencode(dict(keyword=tag, sort=sort, page=index+1, **filters))
            pages.append(path)
            expected[path] = dict(total=len(items), pageSize=24, page=index+1,
                                  items=items[index*24:(index+1)*24])
    for p in rows[:640]:
        path = f"/products/{p['productId']}"
        details.append(path)
        expected[path] = p
    # 每轮两次相同方向的遍历。首屏和首个详情持续被重读，其余键的复用距离固定。
    sweep = []
    for i, page in enumerate(pages):
        sweep.extend([page, *details[5*i:5*i+5], pages[0], details[0]])
        if i % 4 == 0:
            sweep.append(category)
    return expected, sweep


def delta(before, after):
    for snapshot in (before, after):
        if snapshot['mode'] not in ('off', 'local', 'redis', 'tiered'):
            raise ValueError
        for k in COUNTERS + ['pageLimit', 'detailLimit', 'l1Entries']:
            if type(snapshot[k]) is not int or snapshot[k] < 0:
                raise ValueError
    if any(before[k] != after[k] for k in ('mode', 'pageLimit', 'detailLimit')):
        raise ValueError
    result = {k: after[k] - before[k] for k in COUNTERS}
    if min(result.values()) < 0:
        raise ValueError
    return result | {k: after[k] for k in ('mode', 'pageLimit', 'detailLimit', 'l1Entries')}


def valid_run(cache, expected):
    mode, pages, details = expected
    return ((cache['mode'], cache['pageLimit'], cache['detailLimit']) == (mode, pages, details)
            and cache['dbLoads'] > 0 and cache['l2Errors'] == 0
            and (cache['l1Hits'] > 0) == (mode in ('local', 'tiered'))
            and (cache['l2Hits'] > 0) == (mode in ('redis', 'tiered')))


def summary(samples):
    times = sorted(ms for ms, outcome in samples)
    counts = Counter(outcome for ms, outcome in samples)
    n = len(samples)
    return dict(n=n, passed=counts['ok'] == n, correct_pct=round(100 * counts['ok'] / n, 4),
                wrong=counts['wrong'], error=counts['error'],
                **{f'p{p}_ms': round(times[ceil(n*p/100)-1], 3) for p in (50, 95, 99)})


def measure(args, conn, tag):
    rows, categories = reference(args, tag)
    if len(rows) != 1000 or get(conn, '/products?keyword=' + tag) != rows:
        raise ValueError('应用与隔离库的随机样本不一致')
    expected, sweep = workload(tag, rows, categories)
    # 公共请求不携带会话。共享测试登录工具也不能跟随重定向到其他实例。
    with patch.object(HTTPRedirectHandler, 'redirect_request', return_value=None):
        admin = Session(args.port, 'shop_admin')
        return benchmark(args, expected, sweep, admin)


def benchmark(args, expected, sweep, admin):
    thread = local()
    connections = []

    def sample(path):
        if not hasattr(thread, 'conn'):
            thread.conn = HTTPConnection('127.0.0.1', args.port, timeout=10)
            connections.append(thread.conn)
        start = perf_counter()
        try:
            body = get(thread.conn, path)
            outcome = 'ok' if body == expected[path] else 'wrong'
        except (HTTPException, OSError, ValueError):
            thread.conn.close()
            outcome = 'error'
        return 1000 * (perf_counter() - start), outcome

    before = previous = admin.check(METRICS)
    delta(before, before)
    db = catalog_probe.db_cost(args)
    samples, rounds = [], []
    active = 0
    start = perf_counter()
    try:
        with ThreadPoolExecutor(WORKERS) as pool:
            for i in range(3):
                if i:
                    sleep(2.1)
                begin = perf_counter()
                current = list(pool.map(sample, sweep * 2))
                duration = perf_counter() - begin
                active += duration
                samples.extend(current)
                after = admin.check(METRICS)
                rounds.append(dict(active_s=round(duration, 3), cache=delta(previous, after),
                                   **summary(current)))
                previous = after
    finally:
        for connection in connections:
            connection.close()
    wall = perf_counter() - start
    cost = catalog_probe.report_cost(args, db)
    if min(cost.values()) < 0:
        raise ValueError
    # map 按提交顺序返回，热点按实际键分组，包含首次读取在内。
    frequencies = Counter(sweep)
    groups = dict(hot=[], medium=[], categories=[])
    for path, sample_result in zip(sweep * 6, samples, strict=True):
        if path == '/products/categories':
            groups['categories'].append(sample_result)
        elif frequencies[path] > 1:
            groups['hot'].append(sample_result)
        else:
            groups['medium'].append(sample_result)
    return dict(workers=WORKERS, rounds=rounds, idle_between_rounds_s=2.1,
                active_s=round(active, 3), wall_including_wait_s=round(wall, 3),
                groups={k: summary(v) for k, v in groups.items()},
                cache=delta(before, after), **summary(samples), **cost)


def main(argv=None):
    parser = ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--expect-mode', choices=['off', 'local', 'redis', 'tiered'])
    parser.add_argument('--page-limit', type=int, default=256)
    parser.add_argument('--detail-limit', type=int, default=1024)
    args = parser.parse_args(argv)
    stage = 'isolation'
    try:
        args.db_port = ports(args.port, args.client_config.read_text(encoding='utf-8-sig'),
                             args.isolated_test_db)
        if not args.mysql or int(sql(args, 'SELECT @@port')) != args.db_port:
            raise ValueError
        stage = 'fixture'
        with redirect_stdout(StringIO()), patch.object(catalog_probe, 'sql', sql), \
                catalog_probe.fixture(args, 1000) as tag:
            stage = 'measure'
            with closing(HTTPConnection('127.0.0.1', args.port, timeout=15)) as conn:
                result = measure(args, conn, tag)
                mode = args.expect_mode or result['cache']['mode']
                result['responses_ok'] = result['passed']
                result['valid_run'] = valid_run(result['cache'], (mode, args.page_limit, args.detail_limit))
                result['passed'] = result['responses_ok'] and result['valid_run']
            stage = 'cleanup'
    except Exception as error:
        result = dict(passed=False, stage=stage, failure=type(error).__name__)
    print(json.dumps(result), flush=True)
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
