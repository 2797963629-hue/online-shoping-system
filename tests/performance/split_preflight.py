"""GG-021、GG-042 Linux 负载机只读预检。默认双端口 SSH 转发，可选私网应用直连。"""
import argparse
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Address, IPv4Network
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from uuid import UUID

from restore_probe import Instance


PRIVATE_NETWORKS = tuple(map(IPv4Network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))


def private_ipv4(host):
    address = IPv4Address(host)
    return str(address) == host and any(address in network for network in PRIVATE_NETWORKS)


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


def check_peer(pid, host):
    # 仅支持两机直连。同一 ssh 进程的已建立连接必须来自另一私网地址且指向应用机。
    snapshot = subprocess.run(['ss', '-H', '-tnp'], check=True, capture_output=True,
                              timeout=5, text=True).stdout
    matches = 0
    for line in snapshot.splitlines():
        fields = re.sub(r'^\s*tcp\s+', '', line).split(maxsplit=5)
        if (len(fields) == 6 and fields[0] == 'ESTAB'
                and re.fullmatch(rf'users:\(\("ssh",pid={pid},fd=\d+\)\)', fields[5].strip())):
            source, local_port = fields[3].rsplit(':', 1)
            peer, peer_port = fields[4].rsplit(':', 1)
            if (peer != host or source == host or not private_ipv4(source)
                    or not 1 <= int(local_port) <= 65535 or not 1 <= int(peer_port) <= 65535):
                raise ValueError
            matches += 1
    if matches != 1:
        raise ValueError


def compare_catalog(instance, port, host='127.0.0.1'):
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
    connection = HTTPConnection(host, port, timeout=5)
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


class PreflightError(ValueError):
    """只报告失败阶段，不回显配置、实例标识、命令错误或 HTTP 原文。"""


def preflight(args):
    stage = 'config'
    try:
        if not (__debug__ and args.isolated_test_db and args.mysql and args.ssh_pid
                and args.ssh_pid > 0 and args.server_uuid):
            raise ValueError
        if args.app_host is not None and not private_ipv4(args.app_host):
            raise ValueError
        mode = args.client_config.stat().st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            raise ValueError
        port = database_port(args.client_config.read_text(encoding='ascii'), args.port)
        stage = 'listeners'
        if args.app_host is None:
            check_listeners(listeners(), args.ssh_pid, args.port, port)
        else:
            check_listeners(listeners(), args.ssh_pid, port)
            check_peer(args.ssh_pid, args.app_host)
        stage = 'instance'
        db = Instance(args, args.client_config, port)
        if db.identify(True) != args.server_uuid:
            raise ValueError
        stage = 'schema'
        db.verify()
        stage = 'catalog'
        compare_catalog(db, args.port, args.app_host or '127.0.0.1')
        return db
    except (ValueError, OSError, subprocess.SubprocessError, HTTPException, TypeError, KeyError, IndexError):
        raise PreflightError(stage) from None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--app-host', help='应用机的 RFC 1918 IPv4，必须与 SSH 对端相同')
    parser.add_argument('--ssh-pid', type=int, required=True)
    parser.add_argument('--server-uuid', type=UUID, required=True)
    parser.add_argument('--mysql', default=shutil.which('mysql'))
    parser.add_argument('--client-config', type=Path, required=True)
    parser.add_argument('--isolated-test-db', action='store_true')
    try:
        preflight(parser.parse_args(argv))
    except PreflightError as error:
        print(json.dumps(dict(ok=False, stage=str(error))))
        return 1
    print(json.dumps(dict(ok=True, memory_guard='load_host_only')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
