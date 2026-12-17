"""隔离实例统计同店首次结算。标准输出只包含脱敏后的计数、延时和语句类型。"""
import argparse
from collections import Counter
from pathlib import Path
import json
import shutil
import statistics
import subprocess
import sys
from time import perf_counter
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'integration'))
from helpers import CART, CHECKOUT, new_user, product, store


def snapshot(args):
    sql = """SELECT digest, count_star, LEFT(digest_text, 100)
             FROM performance_schema.events_statements_summary_by_digest
             WHERE schema_name='shopping_lab'
             AND digest_text REGEXP '^(SELECT|INSERT|UPDATE|DELETE) '
             AND digest_text NOT LIKE 'SELECT @@%';
             SELECT variable_name, variable_value, 'counter'
             FROM performance_schema.global_status
             WHERE variable_name IN ('Innodb_row_lock_waits','Innodb_row_lock_time');"""
    output = subprocess.check_output([
        args.mysql, '--defaults-file=' + str(args.client_config.resolve()), '--no-login-paths',
        '--protocol=TCP', '--host=127.0.0.1', '--batch', '-N', '-e', sql], encoding='utf-8')
    result = {}
    for line in output.splitlines():
        key, count, statement = line.split('\t', 2)
        if statement.replace('`', '').startswith((
                'SELECT group_id FROM checkout_group WHERE pay_status',
                'SELECT t . order_id , t . return_id FROM order_return')):
            continue  # 排除两个定时扫描，保留查询结算组等业务语句
        result[key] = (int(count), statement)
    return result


def measure(args, customer, address, items):
    for item in items:
        customer.check(f"{CART}/{item['productId']}", dict(quantity=1))
    payload = dict(**address, requestId=str(uuid4()), items=items)
    before = snapshot(args)
    start = perf_counter()
    result = customer.check(CHECKOUT, payload)
    elapsed = (perf_counter() - start) * 1000
    after = snapshot(args)
    assert result['totalAmount'] == len(items) and len(result['orders']) == 1
    statements = Counter()
    waits = {}
    for key, (total, statement) in after.items():
        delta = total - before.get(key, (0, ''))[0]
        if statement == 'counter':
            waits[key] = delta
        elif delta:
            statements[statement] += delta
    assert len(waits) == 2 and statements.total() > 0, '请检查监控库、连接权限及语句摘要配置'
    customer.pay(result['groupId'])
    return dict(sql=statements.total(), ms=round(elapsed, 2), **waits, statements=dict(sorted(statements.items())))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--samples', type=int, default=5)
    args = parser.parse_args()
    if not (args.isolated_test_db and args.mysql and __debug__ and 0 < args.port < 65536
            and args.samples > 0 and args.client_config.is_file()):
        parser.error('需要独立测试库、MySQL 客户端及其配置、正样本数和 Python 断言')
    snapshot(args)
    seller, buyer = store(args.port), new_user(args.port)
    address = buyer.delivery()
    items = [dict(productId=product(seller, '结算样例', 1, args.samples * 3 + 4),
                  quantity=1, confirmedPrice=1) for _ in range(100)]
    for size in (1, 10, 100):
        measure(args, buyer, address, items[:size])  # 预热，另建请求号
        samples = [measure(args, buyer, address, items[:size]) for _ in range(args.samples)]
        print(json.dumps(dict(size=size, sql=[s['sql'] for s in samples],
                              median_ms=statistics.median(s['ms'] for s in samples), samples=samples)),
              flush=True)


if __name__ == '__main__':
    main()
