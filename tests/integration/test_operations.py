"""管理员运行监控。仅连接无人并行访问的独立测试实例。"""
import argparse
from contextlib import closing
import json
from time import time

if __package__:
    from .helpers import Session
    from .test_events import Stream
else:
    from helpers import Session
    from test_events import Stream


OPERATIONS = "/api/admin/operations"
POOL = {"poolActive", "poolMax", "poolPending"}
POOL_COUNTERS = {"poolAcquisitions", "poolAcquireNanos", "poolAcquireMaxNanos", "poolTimeouts"}
METRICS = {
    "sampledAt", "uptimeSeconds", "heapUsedBytes", "heapMaxBytes", "activeStreams",
    "requests60s", "errors60s", "slowRequests60s", "slowSql60s", "overdueGroups",
    "oldestOverdueSeconds",
}


def snapshot(admin):
    with admin.client.open(admin.base + OPERATIONS, timeout=10) as response:
        assert response.status == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.headers.get_content_type() == "application/json"
        data = json.load(response)
    assert isinstance(data, dict) and set(data) == METRICS | POOL | POOL_COUNTERS, "运行监控字段不符合白名单"
    for key in METRICS:
        assert type(data[key]) is int and data[key] >= 0, key
    # 已有其他监控占用 Hikari 采集器时，连接池瞬时读数仍可用，累计值单独整组降级。
    for group in (POOL, POOL_COUNTERS):
        if any(data[key] is not None for key in group):
            for key in group:
                assert type(data[key]) is int and data[key] >= 0, key
    if data["poolMax"] is not None:
        assert 0 < data["poolMax"] and data["poolActive"] <= data["poolMax"]
    if data["poolAcquisitions"] is not None:
        assert data["poolAcquireMaxNanos"] <= data["poolAcquireNanos"]
    assert abs(data["sampledAt"] - time() * 1000) < 60000, "采样时间应为当前 Unix 毫秒"
    assert 0 < data["heapUsedBytes"] <= data["heapMaxBytes"]
    assert data["errors60s"] <= data["requests60s"] and data["slowRequests60s"] <= data["requests60s"]
    if data["overdueGroups"] == 0:
        assert data["oldestOverdueSeconds"] == 0
    return data


def verify(port):
    admin, seller = Session(port, "shop_admin"), Session(port, "shop_owner")
    admin_id = admin.check("/api/me")["userId"]
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")

    # 前一套件的请求可能在采样期间滑出 60 秒窗口，残留长连接也可能被心跳清理。
    # 只在总增量偏小时重新测量，最终仍对各阶段做精确断言。
    for _ in range(3):
        buyer = Session(port, "buyer_lin")
        buyer_id = buyer.check("/api/me")["userId"]
        before = snapshot(admin)
        assert guest.send(OPERATIONS)[0] == 401
        assert buyer.send(OPERATIONS)[0] == seller.send(OPERATIONS)[0] == 403
        admin.client.addheaders = [("X-Expected-User", str(buyer_id))]
        assert admin.send(OPERATIONS)[0] == 403
        admin.client.addheaders = [("X-Expected-User", str(admin_id))]
        with guest.client.open(guest.base + "/admin.html", timeout=10) as response:
            assert response.status == 200 and response.read()

        with closing(Stream(buyer, f"storefront&expectedUserId={buyer_id}")) as stream:
            connected = snapshot(admin)
            buyer.check("/api/me")
            guest.check("/products")
            guest.check("/products/page?pageSize=1")
            assert guest.send("/products/page?page=0")[0] == 400
            measured = snapshot(admin)
            buyer.check("/api/session", method="DELETE")
            assert stream.next_event() is None, "退出登录后组合订阅应关闭"
        after = snapshot(admin)
        if (after["requests60s"] >= before["requests60s"] + 5
                and after["errors60s"] >= before["errors60s"]
                and after["activeStreams"] >= before["activeStreams"]):
            break

    assert connected["activeStreams"] == measured["activeStreams"] == before["activeStreams"] + 1
    assert after["activeStreams"] == before["activeStreams"]
    assert connected["requests60s"] == before["requests60s"], "监控、静态资源或 SSE 被计入业务请求"
    assert measured["requests60s"] == connected["requests60s"] + 4, "业务接口应逐次计数，包括 4xx"
    assert after["requests60s"] == measured["requests60s"] + 1, "退出登录仅计一次，排除 SSE 结束"
    assert after["errors60s"] == before["errors60s"], "4xx 不计入服务端错误"
    # 标准集成实例独占 Hikari 采集器。全局累计值也含监控查询，不限定每个接口借用次数。
    for key in POOL_COUNTERS:
        assert all(s[key] is not None for s in (before, connected, measured, after)), f"标准实例应能采集 {key}"
        assert before[key] <= connected[key] <= measured[key] <= after[key], key
    assert before["poolAcquisitions"] > 0 and before["poolAcquireMaxNanos"] > 0
    assert measured["poolAcquisitions"] > connected["poolAcquisitions"], "业务访问后借连接次数应增长"
    assert measured["poolAcquireNanos"] > connected["poolAcquireNanos"], "业务访问后借连接累计耗时应增长"
    print("通过　管理员权限、身份校验、禁用缓存、指标白名单、连接池累计值、业务计数和组合订阅生命周期")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
