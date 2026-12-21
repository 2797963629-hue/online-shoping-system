"""验证 SSE 协议、会话隔离、交易提交与回滚。仅在专用集成测试库运行。"""
import argparse
import json
import socket
from contextlib import ExitStack, closing
from http.client import HTTPConnection
from queue import Empty, Queue
from threading import Event, Thread
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, Request
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, GOODS, ORDERS, Session, new_user, register_user, store
else:
    from helpers import CART, CHECKOUT, GOODS, ORDERS, Session, new_user, register_user, store


class Stream:
    """复用业务会话的 cookie，单独读长连接。注释不计入业务事件。"""

    def __init__(self, session, scope):
        self.scope = scope.partition("&")[0]
        path = "/api/events?scope=" + scope
        request = Request(session.base + path, headers={"Accept": "text/event-stream"})
        for handler in session.client.handlers:
            if isinstance(handler, HTTPCookieProcessor):
                handler.cookiejar.add_cookie_header(request)
        self.http = HTTPConnection(request.host, timeout=5)
        self.http.request("GET", path, headers=dict(request.header_items()))
        self.response = self.http.getresponse()
        assert self.response.status == 200 and self.response.getheader("Cache-Control") == "no-store"
        assert self.response.getheader("Content-Type").startswith("text/event-stream")
        self.http.sock.settimeout(30)
        self.inbox = Queue()
        self.heartbeat = Event()
        self.reader = Thread(target=self.read, daemon=True)
        self.reader.start()
        assert self.next_event() == ("ready", {})

    def read(self):
        try:
            event, data = "", []
            while line := self.response.readline():
                text = line.decode().rstrip("\r\n")
                if text.startswith(":"):
                    self.heartbeat.set()
                elif text.startswith("event:"):
                    event = text[6:].strip()
                elif text.startswith("data:"):
                    data.append(text[5:])
                elif not text and data:
                    self.inbox.put((event, json.loads("\n".join(data))))
                    event, data = "", []
                else:
                    assert text == "", "收到未约定的 SSE 字段"
        except Exception as exc:
            self.inbox.put(exc)
        finally:
            self.inbox.put(None)
            self.response.close()
            self.http.close()

    def next_event(self, timeout=4):
        try:
            result = self.inbox.get(timeout=timeout)
        except Empty:
            raise AssertionError("未按时收到 SSE 消息") from None
        if isinstance(result, Exception):
            raise result
        return result

    def change(self, timeout, stock_ids=None):
        name, payload = self.next_event(timeout)
        assert name == "change" and set(payload) in ({"topics"}, {"topics", "stockIds"})
        topics = payload["topics"]
        assert isinstance(topics, list) and topics and len(topics) == len(set(topics))
        if "stockIds" in payload:
            assert self.scope in ("catalog", "storefront") and "catalog" in topics
            ids = payload["stockIds"]
            assert isinstance(ids, list) and 1 <= len(ids) <= 64
            assert all(type(pid) is int and 0 < pid < 2**53 for pid in ids)
            assert len(ids) == len(set(ids))
        # 旧调用者只核对主题。指定空集合要求全量通知，非空集合要求精确匹配。
        if "catalog" in topics and stock_ids is not None:
            actual = set(payload.get("stockIds", ()))
            assert actual == set(stock_ids), (actual, stock_ids)
        return set(topics)

    def expect(self, topics, timeout=4, *, stock_ids=None):
        assert self.change(timeout, stock_ids) == set(topics.split())

    def expect_storefront(self, topics, *, stock_ids=None):
        # 目录由分组调度，私有消息可先到、后到或与之合帧。缺失、重复和多余主题都应失败。
        deadline = monotonic() + 4
        while topics:
            frame = self.change(max(0, deadline - monotonic()), stock_ids)
            assert frame <= topics, (frame, topics)
            topics -= frame

    def close(self):
        connection = self.http.sock
        if connection:
            try:
                connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        # Windows 上读取线程可能仍持有响应缓冲区的锁，交给该线程关闭响应。
        self.reader.join(timeout=0.1)


def denied(session, scope, status):
    request = Request(session.base + "/api/events?scope=" + scope, headers={"Accept": "text/event-stream"})
    try:
        with session.client.open(request, timeout=4):
            raise AssertionError(f"不应允许订阅 {scope}")
    except HTTPError as error:
        with error:
            assert error.code == status, (scope, error.code)


def verify(port):
    buyer, seller, outsider = new_user(port), new_user(port), new_user(port)
    other_shop = store(port)
    admin, guest = Session(port, "shop_admin"), Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    address = buyer.delivery()
    for scope in ("customer", "merchant", "admin"):
        denied(guest, scope, 401)
    for scope in ("merchant", "admin"):
        denied(buyer, scope, 403)
    denied(admin, "customer", 403)
    denied(guest, "unknown", 400)
    buyer_id = buyer.check("/api/me")["userId"]
    other_id = outsider.check("/api/me")["userId"]
    storefront = f"storefront&expectedUserId={buyer_id}"
    denied(guest, storefront, 401)
    denied(admin, "storefront&expectedUserId=" + str(admin.check("/api/me")["userId"]), 403)
    denied(outsider, storefront, 403)
    for suffix in ("", "&expectedUserId=", "&expectedUserId=abc", "&expectedUserId=0",
                   f"&expectedUserId={buyer_id}&expectedUserId={buyer_id}"):
        denied(buyer, "storefront" + suffix, 400)

    with ExitStack() as stack:
        streams = {}

        def connect(key, session, scope):
            streams[key] = stack.enter_context(closing(Stream(session, scope)))

        def expect(*, stock_ids=(), **changes):
            for key, topics in changes.items():
                streams[key].expect(topics, stock_ids=stock_ids)
            for key, private in (("tab1", "buyer"), ("tab2", "buyer"), ("independent", "buyer"),
                                 ("other_tab", "other")):
                if key in streams:
                    topics = changes.get("public", "") + " " + changes.get(private, "")
                    streams[key].expect_storefront(set(topics.split()), stock_ids=stock_ids)
            # 同时排查重复事件、无关店铺和旁观账号收到的事件。
            sleep(0.12)
            for key, stream in streams.items():
                assert stream.inbox.empty(), f"{key} 收到了额外消息"

        connect("public", guest, "catalog")
        connect("admin", admin, "admin")
        connect("buyer", buyer, "customer")
        connect("owner", seller, "customer")
        connect("other", outsider, f"customer&userId={buyer_id}")
        connect("tab1", buyer, storefront)
        connect("tab2", buyer, storefront)
        independent = Session(port, buyer.user)
        connect("independent", independent, storefront)
        connect("other_tab", outsider, f"storefront&expectedUserId={other_id}&userId={buyer_id}")
        seller.check("/api/me/shop-applications", dict(shopName="实时店" + uuid4().hex[:8],
                     introduction="同步验收", requestId=str(uuid4())))
        expect(owner="profile", admin="platform")
        app = seller.check("/api/me/shop")["application"]["applicationId"]
        review = f"/api/admin/applications/{app}"
        admin.check(review, dict(decision="APPROVED"), "PUT")
        expect(owner="profile", admin="platform")
        shop_id = seller.check("/api/me/shop")["shop"]["shopId"]
        connect("shop", seller, "merchant")
        connect("other_shop", other_shop, f"merchant&shopId={shop_id}")
        admin.check(review, dict(decision="APPROVED"), "PUT")
        expect()
        print("通过　匿名握手、登录权限、入驻审批和重复审核静默")

        seller.check(GOODS, dict(productName="同步笔", unitPrice=3.5, categoryId=20))
        pid = seller.check("/api/merchant/catalog")["products"][0]["productId"]
        item = f"{GOODS}/{pid}"
        expect(shop="products", admin="platform products")
        stock = dict(requestId=str(uuid4()), delta=2)
        seller.check(item + "/stock", stock)
        expect(shop="products", admin="products")
        seller.check(item + "/stock", stock)
        expect()
        seller.check(item + "/stock", dict(requestId=str(uuid4()), delta=1))
        expect(shop="products", admin="products")
        seller.check(item + "/visibility", dict(active=True), "PUT")
        expect(shop="products", admin="platform products", public="catalog")
        seller.check(item + "/visibility", dict(active=True), "PUT")
        expect()
        for blocked in (True, False):
            admin.check(f"/api/admin/products/{pid}/moderation", dict(blocked=blocked, reason="核对"), "PUT")
            expect(shop="products", admin="platform products", public="catalog")
        for enabled in (False, True):
            admin.check(f"/api/admin/shops/{shop_id}", dict(enabled=enabled, reason="核对"), "PUT")
            expect(owner="profile", shop="shop products", admin="platform products", public="catalog")
        print("通过　草稿和未上架库存不对外广播，上架、监管和店铺状态按范围更新")

        version = seller.check("/api/merchant/catalog")["products"][0]["editVersion"]
        seller.check(item, dict(productName="同步笔", unitPrice=3.5, categoryId=20,
                                description="已编辑", editVersion=version), "PUT")
        expect(shop="products", admin="products", public="catalog")
        # 当前有 3 件，补货至 4 件时才可按编号刷新。售罄和恢复可能改变分页顺序。
        for delta, ids in ((1, {pid}), (-4, ()), (2, ())):
            seller.check(item + "/stock", dict(requestId=str(uuid4()), delta=delta))
            expect(shop="products", admin="products", public="catalog", stock_ids=ids)
        assert buyer.check(f"/products/{pid}")["stockQty"] == 2
        print("通过　补货标明可见商品，编辑、售罄和恢复均通知全量刷新")

        cart = f"{CART}/{pid}"
        buyer.check(cart, dict(quantity=3))
        expect(buyer="cart")
        payload = dict(**address, requestId=str(uuid4()), items=[dict(productId=pid, quantity=3, confirmedPrice=3.5)])
        # 已写入结算组后库存校验失败，完整事务回滚，购物车保留。
        assert buyer.send(CHECKOUT, payload)[0] == 409
        assert buyer.send(CHECKOUT + "/" + payload["requestId"])[0] == 404
        assert buyer.check(CART)[0]["quantity"] == 3
        assert buyer.send(cart, dict(quantity=1, previous=2), "PUT")[0] == 409
        expect()
        buyer.check(cart, dict(quantity=1, previous=3), "PUT")
        expect(buyer="cart")
        payload["items"][0]["quantity"] = 1
        purchase = buyer.check(CHECKOUT, payload)
        expect(buyer="cart orders", shop="orders products", public="catalog", admin="products", stock_ids={pid})
        assert buyer.check(CART) == [] and buyer.check(f"/products/{pid}")["stockQty"] == 1
        assert buyer.check(CHECKOUT, payload) == purchase
        expect()
        buyer.check(f"/api/me/groups/{purchase['groupId']}/cancel", {}, "PUT")
        expect(buyer="orders", shop="orders products", public="catalog", admin="products", stock_ids={pid})
        assert buyer.check(f"/products/{pid}")["stockQty"] == 2
        print("通过　库存不足事务回滚、购物车冲突、结算合并、幂等重试和取消释放库存")

        seller.check(GOODS, dict(productName="同步纸", unitPrice=3.5, categoryId=20))
        expect(shop="products", admin="platform products")
        second = seller.check("/api/merchant/catalog")["products"][1]["productId"]
        seller.check(f"{GOODS}/{second}/stock", dict(requestId=str(uuid4()), delta=2))
        expect(shop="products", admin="products")
        seller.check(f"{GOODS}/{second}/visibility", dict(active=True), "PUT")
        expect(shop="products", admin="platform products", public="catalog")
        # 同单中第二件售罄时整帧回退。两件均有余量时合并编号，随后下架一件再取消不可泄露它。
        for qty, ids in ((2, ()), (1, {pid, second})):
            lines = [dict(productId=pid, quantity=1, confirmedPrice=3.5),
                     dict(productId=second, quantity=qty, confirmedPrice=3.5)]
            for line in lines:
                buyer.check(f"{CART}/{line['productId']}", dict(quantity=line["quantity"]))
                expect(buyer="cart")
            group = buyer.check(CHECKOUT, dict(payload, requestId=str(uuid4()), items=lines))["groupId"]
            expect(buyer="cart orders", shop="orders products", public="catalog", admin="products", stock_ids=ids)
            if qty == 1:
                seller.check(f"{GOODS}/{second}/visibility", dict(active=False), "PUT")
                expect(shop="products", admin="platform products", public="catalog")
            buyer.check(f"/api/me/groups/{group}/cancel", {}, "PUT")
            expect(buyer="orders", shop="orders products", public="catalog", admin="products")
        print("通过　同单多商品预占合并公开编号，混入售罄、恢复或已下架商品时整帧回退")

        def pay():
            buyer.check(cart, dict(quantity=1))
            expect(buyer="cart")
            result = buyer.check(CHECKOUT, dict(payload, requestId=str(uuid4())))
            expect(buyer="cart orders", shop="orders products", public="catalog", admin="products", stock_ids={pid})
            buyer.pay(result["groupId"])
            expect(buyer="orders", shop="orders", admin="orders")
            return result["orders"][0]["orderId"]

        order = pay()
        me = f"{ORDERS}/{order}"
        buyer.check(me + "/refund", dict(requestId=str(uuid4()), reason="申请退款"), "PUT")
        expect(buyer="orders", shop="orders")
        seller.check(f"/api/merchant/refunds/{order}", dict(decision="REJECTED", rejectionReason="已备货"), "PUT")
        expect(buyer="orders", shop="orders")
        buyer.check(me + "/disputes", dict(kind="DIRECT", evidence="请求平台复核"), "PUT")
        expect(buyer="orders", shop="orders", admin="orders")
        case = buyer.check(f"{ORDERS}?orderId={order}")[0]["dispute"]["disputeId"]
        admin.check(f"/api/admin/disputes/{case}", dict(decision="APPROVED", note="同意退款"), "PUT")
        expect(buyer="orders", shop="orders products", public="catalog", admin="orders products", stock_ids={pid})
        print("通过　付款、退款审核、平台争议和退款回补按事务更新")

        order = pay()
        me, trade = f"{ORDERS}/{order}", f"/api/merchant/orders/{order}"
        seller.check(trade + "/ship", dict(trackingNo="SSE-001"), "PUT")
        expect(buyer="orders", shop="orders")
        buyer.check(me + "/receive", {}, "PUT")
        expect(buyer="orders", shop="orders")
        seller.check("/api/merchant/return-address", dict(recipient="售后", phone="13800000000", location="验收路 1 号"), "PUT")
        expect(shop="shop")
        buyer.check(me + "/returns", dict(requestId=str(uuid4()), reason="整单退回"), "PUT")
        expect(buyer="orders", shop="orders")
        assert streams["public"].heartbeat.wait(17), "未收到 SSE 心跳注释"
        assert streams["tab1"].heartbeat.wait(17), "组合订阅未收到 SSE 心跳注释"
        expect()
        register_user(buyer)
        for key in ("buyer", "tab1", "tab2"):
            assert streams.pop(key).next_event() is None
        denied(buyer, storefront, 403)
        new_id = buyer.check("/api/me")["userId"]
        connect("reconnected", buyer, f"storefront&expectedUserId={new_id}")
        buyer.check(cart, dict(quantity=1))
        expect(reconnected="cart")
        outsider.check(cart, dict(quantity=1))
        expect(other="cart")
        independent.check(cart, dict(quantity=1))
        expect(independent="cart")
        independent.check("/api/session", method="DELETE")
        assert streams.pop("independent").next_event() is None
        denied(independent, storefront, 401)
        seller.check("/api/session", method="DELETE")
        for key in ("shop", "owner"):
            assert streams.pop(key).next_event() is None
        expect()
        print("通过　发货、收货、店铺设置、退货、心跳、跨店隔离、组合订阅、多标签换号与登出")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
