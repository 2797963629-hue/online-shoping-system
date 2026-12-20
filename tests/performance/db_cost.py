"""GG-028 只读采集隔离 MySQL 8.4 的性能摘要。先保存标准输出，再用 --before 指定该文件。

SQL 耗时是已完成语句的累计时间，含并行重叠。SUM_LOCK_TIME 为表锁时间。
行锁等待和慢查询按整个隔离实例计，商品记录的等待数仅为采样瞬间值。
"""
import argparse
from configparser import Error as ConfigError
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys

from restore_probe import Instance, client


# 客户端不选默认数据库，避免观测语句混入 shopping_lab 的业务摘要。
# 不取 QUERY_SAMPLE_TEXT 或 DIGEST_TEXT 原文，仅在服务端映射为有限类别。
SQL = """
SELECT UNIX_TIMESTAMP(),
       (SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Uptime'),
       (SELECT COUNT(*) FROM performance_schema.setup_consumers
        WHERE NAME='statements_digest' AND ENABLED='YES'),
       (SELECT COUNT(*) FROM performance_schema.events_statements_summary_by_digest WHERE DIGEST IS NULL),
       @@GLOBAL.long_query_time,
       (SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Slow_queries'),
       (SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Innodb_row_lock_waits'),
       (SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Innodb_row_lock_time'),
       (SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID)
          FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l
            ON l.ENGINE=w.ENGINE AND l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID
         WHERE l.OBJECT_SCHEMA='shopping_lab' AND l.OBJECT_NAME='product' AND l.LOCK_TYPE='RECORD');
SELECT DIGEST,
       CASE WHEN DIGEST_TEXT LIKE '%`product`%' AND DIGEST_TEXT LIKE '%FOR UPDATE%' THEN 'product_lock'
            WHEN DIGEST_TEXT LIKE 'UPDATE %' AND DIGEST_TEXT LIKE '%`product`%' THEN 'product_update'
            WHEN DIGEST_TEXT LIKE '%FOR UPDATE%' THEN 'locking_read'
            WHEN DIGEST_TEXT LIKE 'SELECT %' THEN 'read'
            ELSE 'write' END,
       COUNT_STAR, SUM_TIMER_WAIT, SUM_LOCK_TIME, SUM_ROWS_EXAMINED, SUM_NO_INDEX_USED, SUM_ERRORS
FROM performance_schema.events_statements_summary_by_digest
WHERE SCHEMA_NAME='shopping_lab' AND DIGEST IS NOT NULL
  AND DIGEST_TEXT REGEXP '^(SELECT|UPDATE|INSERT|DELETE|REPLACE) ';
"""
KINDS = {'product_lock', 'product_update', 'locking_read', 'read', 'write'}
COUNTERS = ('slow_queries', 'row_lock_waits', 'row_lock_ms')
FIELDS = ('calls', 'elapsed_ps', 'table_lock_ps', 'rows_examined', 'no_index', 'errors')


def counter(value):
    if not re.fullmatch('[0-9]+', value):
        raise ValueError
    return int(value)


def snapshot(args):
    port, _ = client(args.client_config)
    instance = Instance(args, args.client_config, port)
    fingerprint = sha256(instance.identify(source=True).bytes).hexdigest()
    header, *rows = instance.query(SQL)
    at, uptime, enabled, lost, threshold, slow, waits, ms, pending = header.split('\t')
    if (enabled != '1' or lost != '0' or not rows or counter(at) < counter(uptime)
            or not re.fullmatch(r'[0-9]+(?:\.[0-9]+)?', threshold)):
        raise ValueError
    counters = dict(zip(COUNTERS, map(counter, (slow, waits, ms)), strict=True))
    statements = {}
    for row in rows:
        digest, kind, *values = row.split('\t')
        if not re.fullmatch('[a-fA-F0-9]{64}', digest) or digest in statements or kind not in KINDS:
            raise ValueError
        statements[digest] = dict(kind=kind, **dict(zip(FIELDS, map(counter, values), strict=True)))
    return dict(server=fingerprint, at=int(at), uptime=int(uptime), long_query_s=float(threshold),
                product_waiters=counter(pending), mysql=counters, statements=statements)


def subtract(current, previous, fields):
    result = {}
    for name in fields:
        old = previous[name]
        if type(old) is not int or not 0 <= old <= current[name]:
            raise ValueError
        result[name] = current[name] - old
    return result


def milliseconds(values):
    return dict(calls=values['calls'], elapsed_ms=round(values['elapsed_ps'] / 1e9, 6),
                table_lock_ms=round(values['table_lock_ps'] / 1e9, 6),
                rows_examined=values['rows_examined'], no_index=values['no_index'], errors=values['errors'])


def delta(before, after):
    if type(before['at']) is not int or type(before['uptime']) is not int:
        raise ValueError
    seconds = after['at'] - before['at']
    elapsed = after['uptime'] - before['uptime']
    previous, current = before['statements'], after['statements']
    if (before['ok'] is not True or before['server'] != after['server'] or seconds < 0 or elapsed < 0
            or abs(seconds - elapsed) > 1 or before['long_query_s'] != after['long_query_s']
            or previous.keys() - current.keys()):
        raise ValueError
    mysql = subtract(after['mysql'], before['mysql'], COUNTERS)
    mysql.update(long_query_s=after['long_query_s'], product_waiters_at_end=after['product_waiters'])
    total = dict.fromkeys(FIELDS, 0)
    costs = []
    for digest, row in current.items():
        values = subtract(row, previous.get(digest, dict.fromkeys(FIELDS, 0)), FIELDS)
        if not values['calls']:
            if any(values.values()):
                raise ValueError
            continue
        for name in FIELDS:
            total[name] += values[name]
        costs.append(dict(digest=digest, kind=row['kind'], **milliseconds(values),
                          mean_ms=round(values['elapsed_ps'] / values['calls'] / 1e9, 6)))
    costs.sort(key=lambda entry: entry['elapsed_ms'], reverse=True)
    return dict(elapsed_s=seconds, mysql=mysql, total=milliseconds(total), by_cost=costs)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    parser.add_argument('--before', type=Path, help='本次压测开始前保存的快照 JSON')
    args = parser.parse_args(argv)
    stage = 'snapshot'
    try:
        if not (__debug__ and args.isolated_test_db and args.mysql):
            raise ValueError
        result = snapshot(args)
        if args.before:
            stage = 'comparison'
            result = delta(json.loads(args.before.read_text(encoding='utf-8-sig')), result)
        output = json.dumps(dict(ok=True, **result), allow_nan=False)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ConfigError, subprocess.SubprocessError):
        print(json.dumps(dict(ok=False, failed=stage)))
        return 1
    print(output)
    return 0


if __name__ == '__main__':
    sys.exit(main())
