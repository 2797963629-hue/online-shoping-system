"""GG-033 在两个专用、停写的本机 MySQL 8.4 测试实例间演练恢复。

仅用于本项目的可信测试库。目标必须全新，失败后保留现场，不自动清理或重试。
备份在内存中传递，适用于功能验收数据集。
"""
import argparse
from configparser import ConfigParser, Error as ConfigError
import json
from pathlib import Path
import re
import subprocess
import sys
from time import perf_counter
from uuid import UUID


VERIFY = Path(__file__).resolve().parents[1] / 'verify_database.py'
USER_SCHEMAS = """FROM information_schema.schemata
    WHERE schema_name NOT IN ('mysql','information_schema','performance_schema','sys')"""
IDENTITY = f"""SELECT @@port, @@version, @@server_uuid, COUNT(*),
    COUNT(CASE WHEN schema_name='shopping_lab' THEN 1 END) {USER_SCHEMAS};"""
TOTALS = """SELECT
    (SELECT COALESCE(SUM(quantity * sale_price),0) FROM order_item),
    (SELECT COALESCE(SUM(paid_amount),0) FROM payment_record),
    (SELECT COALESCE(SUM(refund_amount),0) FROM v_refund_settlement);"""


def client(path):
    raw = path.read_text(encoding='utf-8-sig')
    # 禁止额外的配置段、包含指令和可能改变连接或错误处理的选项。
    config = ConfigParser(interpolation=None, delimiters=('=',))
    config.read_string(raw)
    if (config.sections() != ['client'] or config.defaults()
            or any(line.lstrip().startswith('!') for line in raw.splitlines())):
        raise ValueError
    options = config['client']
    port = options.getint('port', 0)
    password = options.get('password', '')
    # Python 与 MySQL 对数字分隔符、注释及转义的解析不同。拒绝含糊写法。
    if len(password) >= 2 and password[0] in ('"', "'") and password[-1] == password[0]:
        password = password[1:-1]
    elif '#' in password:
        raise ValueError
    if (set(options) - {'user', 'password', 'host', 'port', 'protocol', 'default-character-set'}
            or any('\n' in value for value in options.values())
            or options.get('user') != 'root' or options.get('host') != '127.0.0.1'
            or options.get('protocol', 'TCP').upper() != 'TCP'
            or not password or any(c in password for c in ('"', "'", '\\', '\0'))
            or options.get('port') != str(port) or not 1024 <= port <= 65535 or port == 3306):
        raise ValueError
    return port, password


def run(command, data=b''):
    return subprocess.run(command, input=data, capture_output=True, check=True, timeout=300).stdout


class Instance:
    def __init__(self, args, config, port):
        self.config = str(config.resolve())
        self.port = port
        self.mysql = args.mysql
        self.options = ['--defaults-file=' + self.config, '--no-login-paths',
                        '--protocol=TCP', '--host=127.0.0.1', f'--port={port}',
                        '--default-character-set=utf8mb4']

    def execute(self, data):
        return run([self.mysql, *self.options, '--batch', '--raw', '-N',
                    '--binary-mode', '--skip-reconnect'], data)

    def query(self, statement):
        return self.execute(statement.encode()).decode('utf-8').splitlines()

    def identify(self, source):
        row, = self.query(IDENTITY)
        port, version, uid, schemas, lab = row.split('\t')
        expected = '1' if source else '0'
        if (int(port) != self.port or not version.startswith('8.4.')
                or schemas != expected or lab != expected):
            raise ValueError
        return UUID(uid)

    def verify(self):
        run([sys.executable, '-B', str(VERIFY), '--mysql', self.mysql, '--client-config', self.config])

    def snapshot(self):
        tables = self.query("""SELECT table_name FROM information_schema.tables
            WHERE table_schema='shopping_lab' AND table_type='BASE TABLE' ORDER BY table_name;""")
        if not tables or any(not re.fullmatch('[a-z0-9_]+', name) for name in tables):
            raise ValueError
        counts = ''.join(f'SELECT COUNT(*) FROM `{table}`;\n' for table in tables)
        values = self.query("USE shopping_lab;\nSET time_zone='+00:00';\n"
                            "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY;\n"
                            + counts + TOTALS + '\nCOMMIT;')
        if len(values) != len(tables) + 1 or not re.fullmatch(r'\d+(?:\.\d+)?(\t\d+(?:\.\d+)?){2}', values[-1]):
            raise ValueError
        return dict(zip(tables, map(int, values[:-1]))), values[-1]

    def restore(self, uid, dump):
        # 在导入连接内再次校验实例和空库条件。PREPARE 失败即中断批处理。
        # 严格 CREATE，预检后若有人抢先建库，MySQL 也会在读取备份前停止。
        guard = f"""SET @guard=IF(@@server_uuid='{uid}' AND @@port={self.port}
            AND NOT EXISTS(SELECT 1 {USER_SCHEMAS}), 'SELECT 1', 'ABORT');
PREPARE guard FROM @guard;
DEALLOCATE PREPARE guard;
CREATE DATABASE shopping_lab CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE shopping_lab;
SET time_zone='+00:00';
"""
        # 只处理 mysqldump 独占一行的视图定义注释，保留项目的 INVOKER 权限。
        dump = re.sub(rb'(?m)^/\*!50013 DEFINER=`[^`\r\n]+`@`[^`\r\n]+` SQL SECURITY INVOKER \*/(?=\r?$)',
                      b'/*!50013 DEFINER=CURRENT_USER SQL SECURITY INVOKER */', dump)
        if not dump.strip():
            raise ValueError
        self.execute(guard.encode() + dump)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--source-config', type=Path, required=True)
    parser.add_argument('--target-config', type=Path, required=True)
    parser.add_argument('--mysql', required=True)
    parser.add_argument('--mysqldump', required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    args = parser.parse_args(argv)
    stage = 'configuration'
    try:
        if not args.isolated_test_db:
            raise ValueError
        src_port, src_password = client(args.source_config)
        dst_port, dst_password = client(args.target_config)
        if src_port == dst_port or src_password == dst_password:
            raise ValueError
        source = Instance(args, args.source_config, src_port)
        target = Instance(args, args.target_config, dst_port)
        stage = 'instances'
        source_id = source.identify(True)
        target_id = target.identify(False)
        if source_id == target_id:
            raise ValueError
        stage = 'verify_source'
        source.verify()
        rows, totals = source.snapshot()
        stage = 'dump'
        start = perf_counter()
        dump = run([args.mysqldump, *source.options, '--single-transaction', '--tz-utc', '--hex-blob',
                    '--set-gtid-purged=OFF', '--no-tablespaces', '--skip-add-drop-table', 'shopping_lab'])
        archived = perf_counter()
        stage = 'restore'
        target.restore(target_id, dump)
        restored = perf_counter()
        stage = 'verify_target'
        target.verify()
        stage = 'compare'
        if (rows, totals) != target.snapshot():
            raise ValueError
    except (ValueError, OSError, ConfigError, subprocess.SubprocessError):
        # 客户端错误、核验结果和配置解析异常可能含明文数据，禁止直接输出。
        print(json.dumps(dict(ok=False, stage=stage)))
        return 1
    print(json.dumps(dict(ok=True, tables=len(rows), rows=rows, totals_match=True,
                          verified=['source', 'target'], dump_bytes=len(dump),
                          dump_ms=round(1000 * (archived - start)),
                          restore_ms=round(1000 * (restored - archived)))))
    return 0


if __name__ == '__main__':
    sys.exit(main())
