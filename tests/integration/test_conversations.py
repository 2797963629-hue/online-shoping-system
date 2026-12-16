"""双客服 HTTP、事务并发与实时通知。只连接独立测试库。"""
import argparse
from contextlib import ExitStack, closing
from time import sleep
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, GOODS, Session, new_user, parallel, product, store
    from .test_events import Stream
else:
    from helpers import CART, CHECKOUT, GOODS, Session, new_user, parallel, product, store
    from test_events import Stream


ME = "/api/me/conversations"
SHOP = "/api/merchant/conversations"
ADMIN = "/api/admin/conversations"


def message(text="咨询", **fields):
    return dict(content=text, requestId=str(uuid4()), **fields)


def conversation(session, path, cid):
    rows = session.check(path)
    assert session.check(path + "/unread") == {"unreadCount": sum(row["unreadCount"] for row in rows)}
    return next(row for row in rows if row["conversationId"] == cid)


def history(path, cid):
    return f"{path}/{cid}/messages"


def read(session, path, cid, mid):
    return session.send(f"{path}/{cid}/read", dict(messageId=mid), "PUT")[0]


def verify(port):
    admin = Session(port, "shop_admin")
    buyer, outsider, a, b = new_user(port), new_user(port), store(port), store(port)
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    for path in (ME, SHOP, ADMIN):
        assert guest.send(path)[0] == 401
        assert guest.send(path + "/unread")[0] == 401
    assert buyer.send(SHOP)[0] == a.send(ADMIN)[0] == admin.send(ME)[0] == 403
    assert buyer.check(ME) == a.check(SHOP) == []
    for actor, path in [(buyer, ME), (a, SHOP), (admin, ADMIN)]:
        actor.client.addheaders = [("X-Expected-User", "0")]
        assert actor.send(path)[0] == 403
        assert actor.send(path + "/unread")[0] == 403
        actor.client.addheaders = []
    book, pen, cable = product(a, "咨询本", 12.5, 10), product(a, "咨询笔", 3, 10), product(b, "咨询线", 9, 10)
    name = buyer.check(f"/products/{book}")["productName"]
    buyer.check(f"{CART}/{book}", dict(quantity=1))
    result = buyer.check(CHECKOUT, dict(**buyer.delivery(), requestId=str(uuid4()),
                         items=[dict(productId=book, quantity=1, confirmedPrice=12.5)]))
    buyer.pay(result["groupId"])
    order = result["orders"][0]["orderId"]
    first = message("这件有货吗？", channel="MERCHANT", productId=book)
    assert a.send(ME, first)[0] == 409
    for channel in ("MERCHANT", "PLATFORM"):
        assert outsider.send(ME, message(channel=channel, orderId=order))[0] == 404
    for wrong in (pen, cable):
        assert buyer.send(ME, message(channel="MERCHANT", productId=wrong, orderId=order))[0] == 404
    for payload in (message(channel="MERCHANT"), message(channel="PLATFORM", productId=book),
                    dict(first, shopId=1), dict(first, senderRole="ADMIN"), dict(first, requestId="bad"),
                    dict(first, content="  "), dict(first, content=42), dict(first, content="中" * 1001),
                    dict(first, productId=1.5)):
        assert buyer.send(ME, payload)[0] == 400
    assert buyer.check(ME) == []
    print("通过　登录态、旧标签、禁止自店、订单归属、伪造关联和文本校验")

    with ExitStack() as stack:
        clients = {key: stack.enter_context(closing(Stream(session, scope))) for key, session, scope in [
            ("buyer", buyer, "customer"), ("other", outsider, "customer"), ("shop", a, "merchant"),
            ("rival", b, "merchant"), ("admin", admin, "admin"), ("public", guest, "catalog")]}

        def expect(*keys):
            for key in keys:
                clients[key].expect("messages")
            sleep(0.12)
            for key, stream in clients.items():
                assert stream.inbox.empty(), f"{key} 收到意外通知"

        submit = lambda: buyer.check(ME, first)
        left, right = parallel(submit, submit)
        assert left == right and set(left) == {"conversationId"}
        cid = left["conversationId"]
        expect("buyer", "shop")
        assert buyer.send(ME, dict(first, content="冲突"))[0] == 409
        assert buyer.send(ME, dict(first, productId=cable))[0] == 409
        own, shop = history(ME, cid), history(SHOP, cid)
        rows = buyer.check(own)
        assert len(rows) == 1 and rows == a.check(shop)
        assert set(rows[0]) == {"messageId", "senderRole", "content", "createdAt", "productId", "productName", "orderId"}
        assert rows[0]["senderRole"] == "CUSTOMER" and rows[0]["productName"] == name
        mid = rows[0]["messageId"]
        assert conversation(a, SHOP, cid)["unreadCount"] == 1
        assert conversation(buyer, ME, cid)["unreadCount"] == 0
        assert b.check(SHOP + "/unread") == {"unreadCount": 0}
        for user, base in ((outsider, ME), (b, SHOP), (admin, ADMIN)):
            assert all(x["conversationId"] != cid for x in user.check(base))
            assert user.send(history(base, cid))[0] == 404
            assert user.send(history(base, cid), message())[0] == 404
            assert read(user, base, cid, mid) == 404
        assert admin.send(f"{ADMIN}/{cid}/resolve", {}, "PUT")[0] == 404
        assert a.send(shop, message(productId=pen))[0] == 400
        expect()
        assert read(a, SHOP, cid, mid) == 204
        expect("shop")
        assert read(a, SHOP, cid, mid) == 204
        expect()
        reply = message("<b>纯文本</b>\n有货")
        send = lambda: a.check(shop, reply)
        assert parallel(send, send) == [left, left]
        expect("shop", "buyer")
        assert a.send(shop, dict(reply, content="换内容"))[0] == 409
        row = conversation(buyer, ME, cid)
        assert set(row) == {"conversationId", "channel", "shopId", "shopName", "customerId", "customerName",
                            "unreadCount", "lastMessage", "updatedAt", "status"}
        assert row["lastMessage"] == reply["content"] and row["unreadCount"] == 1
        assert buyer.check(own)[-1]["senderRole"] == "MERCHANT"
        assert read(buyer, ME, cid, buyer.check(own)[-1]["messageId"]) == 204
        expect("buyer")
        print("通过　并发首发及回复幂等、商家隔离、读回执仅通知己方")

        platform = message("请协助", channel="PLATFORM")
        pid = buyer.check(ME, platform)["conversationId"]
        expect("buyer", "admin")
        assert buyer.check(ME, message(channel="PLATFORM", orderId=order))["conversationId"] == pid
        expect("buyer", "admin")
        assert a.send(history(SHOP, pid))[0] == 404
        assert b.send(history(SHOP, pid), message())[0] == 404
        assert a.send(f"{ADMIN}/{pid}/resolve", {}, "PUT")[0] == 403
        desk = history(ADMIN, pid)
        record = conversation(admin, ADMIN, pid)
        assert record["shopId"] is None and record["shopName"] is None and record["unreadCount"] == 2
        messages = admin.check(desk)
        assert messages[-1]["orderId"] == order
        assert read(admin, ADMIN, pid, mid) == 404
        assert buyer.send(own + "?before=" + str(messages[0]["messageId"]))[0] == 404
        assert read(admin, ADMIN, pid, messages[0]["messageId"]) == 204
        expect("admin")
        assert conversation(admin, ADMIN, pid)["unreadCount"] == 1
        answer = message("已核实")
        admin.check(desk, answer)
        expect("buyer", "admin")
        resolve = f"{ADMIN}/{pid}/resolve"
        admin.check(resolve, {}, "PUT")
        expect("buyer", "admin")
        admin.check(resolve, {}, "PUT")
        admin.check(desk, answer)
        assert conversation(buyer, ME, pid)["status"] == "RESOLVED"
        expect()
        assert buyer.check(history(ME, pid), message("补充问题"))["conversationId"] == pid
        expect("buyer", "admin")
        assert conversation(admin, ADMIN, pid)["status"] == "OPEN"
        assert buyer.check(ME)[0]["conversationId"] == pid
        print("通过　平台收件箱隔离、关联订单、处理完成、重试静默、新消息重开及 SSE 路由")

    a.check(f"{GOODS}/{book}", dict(categoryId=20, productName="改名后", unitPrice=14, editVersion=0), "PUT")
    a.check(f"{GOODS}/{book}/visibility", dict(active=False), "PUT")
    assert buyer.check(ME, first) == left
    assert buyer.send(ME, message(channel="MERCHANT", productId=book))[0] == 404
    assert buyer.check(ME, message(channel="MERCHANT", orderId=order, productId=book)) == left
    assert buyer.check(own)[-1]["productName"] == name
    assert buyer.check(ME, message(channel="MERCHANT", orderId=order)) == left
    assert buyer.check(ME, message(channel="MERCHANT", productId=pen)) == left
    second = buyer.check(ME, message(channel="MERCHANT", productId=cable))["conversationId"]
    assert second != cid and len(buyer.check(ME)) == 3 and len(b.check(SHOP)) == 1
    assert buyer.check(ME)[0]["conversationId"] == second
    assert buyer.check(ME)[0]["shopId"] != conversation(buyer, ME, cid)["shopId"]
    print("通过　每店独立会话、下架后重试、成交名称快照、最近消息排序")

    for i in range(52):
        a.check(shop, message("🙂" * 1000 if i == 0 else f"客服回复 {i}"))
    latest = buyer.check(own)
    assert len(latest) == 50 and latest[-1]["content"] == "客服回复 51"
    earlier = buyer.check(own + "?before=" + str(latest[0]["messageId"]))
    all_rows = earlier + latest
    ids = [row["messageId"] for row in all_rows]
    assert len(all_rows) == 57 and ids == sorted(set(ids))
    assert earlier[-2]["content"] == "🙂" * 1000
    assert buyer.check(own + "?before=" + str(ids[0])) == []
    assert conversation(buyer, ME, cid)["unreadCount"] == 52
    assert parallel(lambda: read(buyer, ME, cid, ids[-20]), lambda: read(buyer, ME, cid, ids[-2])) == [204, 204]
    assert read(buyer, ME, cid, ids[-10]) == 204
    assert conversation(buyer, ME, cid)["unreadCount"] == 1
    assert parallel(lambda: read(buyer, ME, cid, ids[-1]), lambda: a.send(shop, message("刚收到"))[0]) == [204, 200]
    assert conversation(buyer, ME, cid)["unreadCount"] == 1
    print("通过　千字多字节文本、50 条倒翻、已读并发只前进、新消息不误读")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
