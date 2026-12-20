"""GG-021 Linux 负载机只读预检。双端口由同一前台 ssh 进程转发，见 split-host.md。"""
import argparse
from http.client import HTTPConnection, HTTPException
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from uuid import UUID

from restore_probe import Instance


def database_port(config, app_port):
    # 仅接受说明中的独立账号与配置格式，拒绝包含指令和可能覆盖端口的其他配置段。
    match = re.fullmatch(r'\[client\]\nhost=127\.0\.0\.1\nuser=gougo_load\n'
                         r'port=([1-9][0-9]{3,4})\npassword=[A-Za-z0-9_-]{32,128}\n?', config)
    if not match:
        raise ValueError
    port = int(match[1])
    if port == app_port or any(not 1024 <= p <= 65535 or p in (3306, 8080) for p in (port, app_port)):
        raise ValueError
    return port


def listeners():
    return subprocess.run(['ss', '-H', '-ltnp'], check=True, capture_output=True,
                          timeout=5, text=True).stdout


def check_listeners(snapshot, pid, *ports):
    seen = set()
    for line in snapshot.splitlines():
        fields = re.sub(r'^\s*tcp\s+', '', line).split(maxsplit=5)
        if len(fields) < 5 or fields[0] != 'LISTEN':
            raise ValueError
        host, port = fields[3].rsplit(':', 1)
        if int(port) not in ports:
            continue
        if (host != '127.0.0.1' or int(port) in seen or len(fields) != 6
                or not re.fullmatch(rf'users:\(\("ssh",pid={pid},fd=\d+\)\)', fields[5].strip())):
            raise ValueError
        seen.add(int(port))
    if seen != set(ports):
        raise ValueError


def compare_catalog(instance, port):
    # 默认第一页有货优先。相同样例也可能来自不同库，capacity.py 仍须比对本批随机商品。
    summary, *rows = instance.query("""
        USE shopping_lab;
        SELECT @@performance_schema, COUNT(*) FROM v_active_product;
        SELECT product_id, stock_qty FROM v_active_product
          ORDER BY (stock_qty > 0) DESC, product_id LIMIT 24;
        SELECT digest_text FROM performance_schema.events_statements_summary_by_digest LIMIT 0;
    """)
    enabled, total = map(int, summary.split())
    if enabled != 1 or total < 1 or len(rows) != min(24, total):
        raise ValueError
    connection = HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        connection.request('GET', '/products/page?page=1')
        reply = connection.getresponse()
        if reply.status != 200:
            raise ValueError
        page = json.loads(reply.read(1024 * 1024))
        if (page['total'] != total or [(item['productId'], item['stockQty']) for item in page['items']]
                != [tuple(map(int, row.split())) for row in rows]):
            raise ValueError
    finally:
        connection.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--ssh-pid', type=int, required=True)
    parser.add_argument('--server-uuid', type=UUID, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    args = parser.parse_args(argv)
    stage = 'config'
    try:
        if not (__debug__ and args.isolated_test_db and args.mysql and args.ssh_pid > 0):
            raise ValueError
        mode = args.client_config.stat().st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            raise ValueError
        port = database_port(args.client_config.read_text(encoding='ascii'), args.port)
        stage = 'listeners'
        check_listeners(listeners(), args.ssh_pid, args.port, port)
        stage = 'instance'
        db = Instance(args, args.client_config, port)
        if db.identify(True) != args.server_uuid:
            raise ValueError
        stage = 'schema'
        db.verify()
        stage = 'catalog'
        compare_catalog(db, args.port)
    except (ValueError, OSError, subprocess.SubprocessError, HTTPException, TypeError, KeyError, IndexError):
        # 不回显配置、实例标识、命令错误或 HTTP 原文。
        print(json.dumps(dict(ok=False, stage=stage)))
        return 1
    print(json.dumps(dict(ok=True, memory_guard='load_host_only')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
