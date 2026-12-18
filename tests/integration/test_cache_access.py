"""GG-029 只读集成检查。Redis 进程由独立环境管理，本脚本不执行停启。"""
import argparse
from json import load
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import ProxyHandler, build_opener
from uuid import uuid4

if __package__:
    from .helpers import Session
else:
    from helpers import Session


PATH = '/api/admin/cache-metrics'
NUMBERS = set(('pageLimit detailLimit l1Hits l1Misses l1Evictions l1Coalesced l1Entries '
               'l2Hits l2Misses l2Errors dbLoads invalidations').split())


def snapshot(admin):
    with admin.client.open(admin.base + PATH, timeout=5) as response:
        assert response.status == 200 and 'no-store' in response.headers['Cache-Control']
        data = load(response)
    assert set(data) == NUMBERS | {'mode'}
    assert data['mode'] in ('off', 'local', 'redis', 'tiered')
    assert all(type(data[k]) is int and data[k] >= 0 for k in NUMBERS)
    return data


def verify(port, expect):
    assert __debug__ and 1024 <= port <= 65535 and port != 8080
    public = build_opener(ProxyHandler({}))
    try:
        with public.open(f'http://127.0.0.1:{port}' + PATH, timeout=5):
            raise AssertionError('匿名不应读到缓存指标')
    except HTTPError as error:
        with error:
            assert error.code == 401, error.code
    assert Session(port, 'buyer_lin').send(PATH)[0] == 403
    assert Session(port, 'shop_owner').send(PATH)[0] == 403
    admin = Session(port, 'shop_admin')
    before = snapshot(admin)
    if not expect:
        print('通过　缓存监控权限、字段和禁止缓存')
        return
    assert before['mode'] == 'tiered'
    # 使用唯一过滤条件，不能让其他用例预热的页面使验证误通过。
    path = '/products/page?keyword=probe' + uuid4().hex
    start = monotonic()
    while monotonic() - start < 28:
        first = admin.check(path)
        assert first['total'] == 0 and first['items'] == []
        assert admin.check(path) == first
        after = snapshot(admin)
        if after['l1Hits'] > before['l1Hits'] and after['dbLoads'] > before['dbLoads']:
            if expect == 'down' and after['l2Errors'] > before['l2Errors']:
                print('通过　Redis 中断仍能查询和本地复用')
                return
            if expect == 'online' and after['l2Hits'] > before['l2Hits']:
                print('通过　过期后从 Redis 补回本地缓存')
                return
        sleep(2.2)
    raise AssertionError('未验证预期的缓存状态 ' + expect)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', required=True, type=int)
    parser.add_argument('--expect', choices=['online', 'down'])
    args = parser.parse_args()
    if not __debug__ or not 1024 <= args.port <= 65535 or args.port == 8080:
        parser.error('只在非默认端口、启用断言的隔离测试实例运行')
    verify(args.port, args.expect)
