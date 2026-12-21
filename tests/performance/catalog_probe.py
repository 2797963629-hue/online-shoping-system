"""只用于可丢弃的独立 MySQL。创建带随机标识的商品、店铺及期初流水，测完自动清理。"""
import argparse
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from json import dumps, loads
from math import ceil
from pathlib import Path
import shutil
from statistics import median
import subprocess
from time import perf_counter
from urllib.parse import urlencode
from uuid import uuid4
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]


def sql(args, text):
    if getattr(args, 'app_host', None) is not None:
        # 隧道若被替换，当前批次的造数、核验和清理都应在读写前中止。
        # 复用预检的回环端口。每条连接禁用自动重连，身份不符时 PREPARE 失败。
        db = args.verified_db
        guard = f"""SET @target=IF(@@server_uuid='{args.server_uuid}' AND @@port={db.port},
            'SELECT 1', 'ABORT');
PREPARE target_guard FROM @target;
DEALLOCATE PREPARE target_guard;
USE shopping_lab;
"""
        return db.execute((guard + text).encode('utf-8')).decode('utf-8').strip()
    command = [args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
               '--protocol=TCP', '--host=127.0.0.1', '--batch', '--raw', '-N',
               '--default-character-set=utf8mb4', 'shopping_lab']
    return subprocess.check_output(command, input=text, encoding='utf-8').strip()


def fetch(port, path, image=False, *, app_host='127.0.0.1'):
    start = perf_counter()
    # 身份核验与后续预热只访问同一目标，不使用环境代理或跟随重定向。
    with closing(HTTPConnection(app_host, port, timeout=15)) as connection:
        connection.request('GET', path)
        with connection.getresponse() as response:
            assert response.status == 200 and not response.headers.get('Content-Encoding')
            raw = response.read()
    elapsed = 1000 * (perf_counter() - start)
    return (None if image else loads(raw)), len(raw), elapsed


@contextmanager
def fixture(args, size):
    # 仅使用本次随机生成的名字和数字构造 SQL。预置三家店，第三家暂停营业。
    tag = 'qa71' + uuid4().hex[:12]
    statements = ['START TRANSACTION;']
    with ZipFile(ROOT / 'database/demo/images.zip') as archive:
        photos = sorted(f for f in archive.namelist() if f.lower().endswith('.jpg'))
        for i, name in enumerate(photos[:size]):
            statements.append(f"SET @img{i}=UNHEX('{archive.read(name).hex()}');")
    for shop in range(3):
        statements.append(f"""
            INSERT INTO user_account(login_name,password_hash,role_code)
            VALUES ('{tag}{shop}','!disabled','customer');
            SET @u=LAST_INSERT_ID();
            INSERT INTO user_role VALUES (@u,'customer'),(@u,'merchant');
            INSERT INTO shop(owner_id,shop_name,introduction,enabled)
            VALUES (@u,'{tag}{shop}','隔离查询样本',{int(shop != 2)});
            SET @shop{shop}=LAST_INSERT_ID();
        """)
    values = []
    for i in range(size + 3):
        # 额外三件分别为下架、平台限制、店铺停业。故意保留同价、缺货、跨分类样本。
        owner = 2 if i == size + 2 else i % 2
        title = ('收纳盒', '记事本', '数据线')[i % 3]
        values.append(f"(@shop{owner},{10 + i % 3 * 10},'{tag} {title} {i:04}',"
                      f"{(i % 13 + 1)}.50,{0 if i % 5 == 0 else 8},{int(i != size)},"
                      f"{int(i == size + 1)},@img{i % min(len(photos), size)})")
    statements.append('INSERT INTO product(shop_id,category_id,product_name,unit_price,stock_qty,'
                      'is_active,blocked,image_data) VALUES ' + ','.join(values) + ';')
    names = ','.join(f"'{tag}{i}'" for i in range(3))
    owners = f"SELECT user_id FROM user_account WHERE login_name IN ({names}) AND password_hash='!disabled'"
    shops = f"SELECT shop_id FROM shop WHERE owner_id IN ({owners}) AND shop_name IN ({names})"
    scope = f"shop_id IN ({shops}) AND product_name LIKE '{tag} %'"
    statements.append(f"""
        INSERT INTO stock_log(shop_id,product_id,change_type,before_qty,delta,after_qty,reason)
        SELECT shop_id,product_id,'OPENING',0,stock_qty,stock_qty,'{tag}' FROM product WHERE {scope};
        COMMIT;
        SELECT COUNT(*), SUM(OCTET_LENGTH(image_data)) FROM product WHERE {scope};
    """)
    result = sql(args, '\n'.join(statements))
    try:
        total, photo_bytes = map(int, result.split())
        assert total == size + 3 and photo_bytes > 0
        print(dumps(dict(visible=size, inserted=total, image_storage_bytes=photo_bytes,
                         keyword=tag)), flush=True)
        yield tag
    finally:
        # 只删除本次带标识的数据，保留外键保护。用户若意外购买过样本则整次删除回滚。
        remaining = sql(args, f"""
            START TRANSACTION;
            DELETE FROM stock_log WHERE shop_id IN ({shops}) AND change_type='OPENING' AND reason='{tag}';
            DELETE FROM product WHERE {scope};
            DELETE FROM shop WHERE owner_id IN ({owners}) AND shop_name IN ({names});
            DELETE FROM user_role WHERE user_id IN ({owners});
            DELETE FROM user_account WHERE login_name IN ({names}) AND password_hash='!disabled';
            COMMIT;
            SELECT COUNT(*) FROM user_account WHERE login_name IN ({names});
        """)
        assert remaining == '0'
        print(dumps(dict(cleaned=total)), flush=True)


def stats(values):
    return dict(n=len(values), p50_ms=round(median(values), 2),
                p95_ms=round(sorted(values)[ceil(.95 * len(values)) - 1], 2))


def db_cost(args):
    raw = sql(args, """SELECT COALESCE(SUM(count_star),0), COALESCE(SUM(sum_rows_examined),0),
             COALESCE(SUM(sum_timer_wait),0)
             FROM performance_schema.events_statements_summary_by_digest
             WHERE schema_name='shopping_lab' AND digest_text LIKE 'SELECT %v_active_product%';""")
    return tuple(map(int, raw.split()))


def report_cost(args, before):
    calls, rows, picoseconds = [a - b for a, b in zip(db_cost(args), before)]
    # 预热后整个采样窗口可能都命中缓存。先确认基线里确实存在商品查询。
    assert before[0] > 0 and calls >= 0, '需要 Performance Schema 的商品查询摘要'
    return dict(db_queries=calls, rows_examined=rows, db_ms=round(picoseconds / 1e9, 2))


def pages(port, keyword, full):
    for options in ({}, {'sort': 'low'}, {'sort': 'high'},
                    {'categoryId': 20, 'inStock': 1, 'sort': 'low'}):
        matching = [p for p in full if ('categoryId' not in options or p['categoryId'] == 20)
                    and (not options.get('inStock') or p['stockQty'] > 0)]
        order = options.get('sort', 'stock')
        expected = sorted(matching, key=lambda p: ((p['stockQty'] == 0) if order == 'stock'
                          else p['unitPrice'] * (1 if order == 'low' else -1), p['productId']))
        for index in range(ceil(len(expected) / 24) + 1):
            query = urlencode(dict(keyword=keyword, page=index + 1, **options))
            page, _, _ = fetch(port, '/products/page?' + query)
            assert page['total'] == len(expected) and page['pageSize'] == 24
            assert page['page'] == index + 1 and page['items'] == expected[index*24:(index+1)*24]
    print(dumps(dict(verified_orders=4, pages=ceil(len(full) / 24),
                     last_count=(len(full) - 1) % 24 + 1)), flush=True)

def probe(args, keyword, size):
    original = '/products?' + urlencode(dict(keyword=keyword))
    paged = '/products/page?' + urlencode(dict(keyword=keyword))
    reference_port = args.baseline_port or args.port
    full, _, _ = fetch(reference_port, original)
    assert len(full) == len({p['productId'] for p in full}) == size
    assert all(p['hasImage'] and p['productName'].startswith(keyword) for p in full)
    expected = sorted(full, key=lambda p: (p['stockQty'] == 0, p['productId']))[:24]
    for label, port, path in [('full', reference_port, original), ('page', args.port, paged)]:
        for _ in range(3):
            fetch(port, path)
        before, times = db_cost(args), []
        for _ in range(args.samples):
            result, length, ms = fetch(port, path)
            assert (result == full if label == 'full' else
                    result['total'] == size and result['items'] == expected)
            times.append(ms)
        print(dumps(dict(mode=label, matched=size, bytes=length, **stats(times),
                         **report_cost(args, before))), flush=True)
    pages(args.port, keyword, full)
    # 分开报告图片，不将缩略图流量计入 JSON。此处逐张读取，不模拟浏览器缓存。
    sizes = [fetch(args.port, f"/products/{p['productId']}/image", image=True)[1] for p in expected]
    print(dumps(dict(images=len(sizes), image_bytes=sum(sizes))), flush=True)
    # 人工热点负载，仅测直查成本，不能据此推断真实顾客访问分布。
    before, times, seen = db_cost(args), [], set()
    for i in range(args.samples):
        pid = full[0 if i % 5 else (i // 5 + 1) % size]['productId']
        obj, _, ms = fetch(args.port, f'/products/{pid}')
        assert obj['productId'] == pid
        seen.add(pid)
        times.append(ms)
    print(dumps(dict(mode='detail', unique=len(seen), repeats=len(times)-len(seen),
                     **stats(times), **report_cost(args, before))), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--baseline-port', type=int, help='可选，指向同一测试库的旧版应用')
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--samples', type=int, default=100)
    parser.add_argument('--size', type=int, choices=[100, 1000], help='默认依次测 100 和 1000')
    args = parser.parse_args()
    if not (args.isolated_test_db and __debug__ and args.mysql and args.client_config.is_file()
            and args.samples > 0 and 0 < args.port < 65536
            and (args.baseline_port is None or 0 < args.baseline_port < 65536)):
        parser.error('需要独立测试库、本机端口、MySQL 客户端配置、有效采样数和 Python 断言')
    for size in ([args.size] if args.size else [100, 1000]):
        with fixture(args, size) as tag:
            probe(args, tag, size)


if __name__ == '__main__':
    main()
