"""商家和平台概览。只在独立测试库运行，按本次新建店铺和订单断言。"""
import argparse
import json
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, GOODS, ORDERS, Session, new_user, product, register_user, store
else:
    from helpers import CART, CHECKOUT, GOODS, ORDERS, Session, new_user, product, register_user, store


SHOP = "/api/merchant/overview"
ADMIN = "/api/admin/overview"


def overview(session, path):
    with session.client.open(session.base + path, timeout=10) as response:
        assert response.status == 200 and response.headers["Cache-Control"] == "no-store"
        result = json.load(response)
    assert all(type(n) is int and n >= 0 for key, n in result.items() if key.endswith("Count"))
    return result


def platform(admin):
    data = overview(admin, ADMIN)
    shops = admin.check("/api/admin/platform")
    cases = admin.check("/api/admin/disputes")
    stats = admin.check("/api/admin/statistics")
    ranked = sorted(stats, key=lambda x: (-x["netSales"], x["shopId"]))
    assert data == dict(
        pendingApplicationCount=sum(a["status"] == "PENDING" for a in shops["applications"]),
        pendingDisputeCount=sum(d["status"] == "PENDING" for d in cases),
        enabledShopCount=sum(s["enabled"] for s in shops["shops"]),
        onSaleCount=admin.check("/api/admin/products?status=ON_SALE&pageSize=1")["total"],
        topShops=[{key: s[key] for key in ("shopId", "shopName", "netSales")} for s in ranked[:4]],
        recentLogs=admin.check("/api/admin/logs?pageSize=3")["items"])
    return data


def verify_cart(port, pid, other):
    user = new_user(port)
    uid = user.check("/api/me")["userId"]
    user.client.addheaders = [("X-Expected-User", str(uid))]
    for item, quantity in [(pid, 2), (pid, 2), (other, 1)]:
        assert user.send(f"{CART}/{item}", dict(quantity=quantity))[0] == 204
    cart = user.check(CART)
    assert len(cart) == 2 and sum(line["quantity"] for line in cart) == 5
    # 模拟同一浏览器切换账户后，旧标签页仍带着前一位顾客的身份。
    register_user(user)
    assert user.send("/api/me")[0] == 403
    assert user.send(CART)[0] == user.send(f"{CART}/{pid}", dict(quantity=1))[0] == 403
    assert user.send(ORDERS)[0] == user.send("/api/me/shop")[0] == 403
    user.client.addheaders = []
    assert user.check("/api/me")["userId"] != uid
    assert user.check(CART) == []
    assert user.check(ORDERS) == [] and user.check("/api/me/shop")["shop"] is None
    print("通过　重复加购累加、角标按总件数计算、切换账户后拒绝旧页面读写")


def preview(order):
    return dict(orderId=order["orderId"], createdAt=order["createdAt"], orderAmount=order["orderAmount"],
                items=[{key: row[key] for key in ("productId", "productName", "quantity")} for row in order["items"]])


def verify(port):
    buyer, admin = new_user(port), Session(port, "shop_admin")
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    for path in (SHOP, ADMIN):
        assert guest.send(path)[0] == 401 and buyer.send(path)[0] == 403
    before = platform(admin)
    a, b = store(port), store(port)
    assert a.send(ADMIN)[0] == admin.send(SHOP)[0] == 403
    zero = overview(a, SHOP)
    assert zero == dict(summary=a.check("/api/merchant/statistics")[0], toShipCount=0,
                        pendingRefundCount=0, pendingInspectionCount=0, soldOutCount=0, toShipOrders=[])
    shop_id = zero["summary"]["shopId"]
    other_id = b.check(SHOP)["summary"]["shopId"]
    assert shop_id != other_id and zero["summary"]["netSales"] == 0
    candidate = new_user(port)
    candidate.check("/api/me/shop-applications", dict(shopName="待审店" + uuid4().hex[:8],
                    introduction="概览测试", requestId=str(uuid4())))
    assert platform(admin)["pendingApplicationCount"] == before["pendingApplicationCount"] + 1
    assert candidate.send(SHOP)[0] == 403
    print("通过　未登录、错误角色、待审商家、空店铺及概览缓存策略")

    book, pen = product(a, "概览本", 12.5, 20), product(a, "概览笔", 3.5, 15)
    cable = product(b, "概览线", 9, 10)
    verify_cart(port, book, cable)
    assert a.send(f"{CART}/{book}", dict(quantity=1))[0] == 409
    address = buyer.delivery()
    ready = []
    for index in range(5):
        lines = [(book, 2, 12.5), (pen, 3, 3.5)]
        if index == 0:
            lines.append((cable, 1, 9))
        for pid, qty, _ in lines:
            buyer.check(f"{CART}/{pid}", dict(quantity=qty))
        items = [dict(productId=pid, quantity=qty, confirmedPrice=price) for pid, qty, price in lines]
        purchase = buyer.check(CHECKOUT, dict(**address, requestId=str(uuid4()), items=items))
        assert a.check(SHOP)["toShipCount"] == index
        buyer.pay(purchase["groupId"])
        ready.append(preview(next(o for o in purchase["orders"] if o["shopId"] == shop_id)))
        if index == 0:
            other_order = preview(next(o for o in purchase["orders"] if o["shopId"] == other_id))

    a.check(f"{GOODS}/{book}", dict(productName="已改名", categoryId=20, unitPrice=88, editVersion=0), "PUT")
    data = overview(a, SHOP)
    assert data == a.check(f"{SHOP}?shopId={other_id}")
    assert data["toShipCount"] == 5 and data["toShipOrders"] == ready[:4]
    assert all(o["orderAmount"] == 35.5 and len(o["items"]) == 2 for o in data["toShipOrders"])
    assert data["summary"] == a.check("/api/merchant/statistics")[0]
    assert data["summary"]["paidOrders"] == 5 and data["summary"]["netSales"] == 177.5
    assert data["soldOutCount"] == 1
    other = overview(b, SHOP)
    assert other["toShipCount"] == 1 and other["toShipOrders"] == [other_order]
    assert other["summary"]["netSales"] == 9 and other["soldOutCount"] == 0
    print("通过　跨店拆单、未付款排除、最早四单、完整成交快照及多商品金额")

    shop_path = f"/api/admin/shops/{shop_id}"
    moderation = f"/api/admin/products/{pen}/moderation"
    assert platform(admin)["onSaleCount"] == before["onSaleCount"] + 2
    admin.check(shop_path, dict(enabled=False, reason="复核"), "PUT")
    assert a.check(SHOP)["soldOutCount"] == 0
    assert platform(admin)["onSaleCount"] == before["onSaleCount"] + 1
    admin.check(shop_path, dict(enabled=True), "PUT")
    admin.check(moderation, dict(blocked=True, reason="检查商品"), "PUT")
    assert a.check(SHOP)["soldOutCount"] == 0
    admin.check(moderation, dict(blocked=False), "PUT")
    a.check(f"{GOODS}/{pen}/visibility", dict(active=False), "PUT")
    assert a.check(SHOP)["soldOutCount"] == 0
    a.check(f"{GOODS}/{pen}/visibility", dict(active=True), "PUT")
    assert a.check(SHOP)["soldOutCount"] == 1
    print("通过　缺货、停业、平台限制、商家下架与在售统计")

    order = ready[0]["orderId"]
    me = f"{ORDERS}/{order}"
    seller = f"/api/merchant/orders/{order}"
    shipment = dict(trackingNo="SHIP-001")
    buyer.check(me + "/refund", dict(requestId=str(uuid4()), reason="申请退款"), "PUT")
    frozen = a.check(SHOP)
    assert frozen["toShipCount"] == 4 and frozen["toShipOrders"] == ready[1:]
    assert frozen["pendingRefundCount"] == 1 and b.check(SHOP) == other
    assert a.send(seller + "/ship", shipment, "PUT")[0] == 409
    refund_id = buyer.check(f"{ORDERS}?orderId={order}")[0]["refundId"]
    a.check(f"/api/merchant/refunds/{order}", dict(refundId=refund_id, decision="REJECTED",
            rejectionReason="已备货"), "PUT")
    assert a.check(SHOP) == data
    buyer.check(me + "/disputes", dict(kind="DIRECT", evidence="请求平台复核"), "PUT")
    assert a.check(SHOP) == dict(frozen, pendingRefundCount=0)
    assert a.send(seller + "/ship", shipment, "PUT")[0] == 409
    assert platform(admin)["pendingDisputeCount"] == before["pendingDisputeCount"] + 1
    case = next(d for d in admin.check("/api/admin/disputes") if d["orderId"] == order)
    admin.check("/api/admin/disputes/" + str(case["disputeId"]), dict(decision="REJECTED", note="维持原决定"), "PUT")
    assert a.check(SHOP) == data
    a.check(seller + "/ship", shipment, "PUT")
    assert a.check(SHOP) == dict(frozen, pendingRefundCount=0)
    print("通过　退款或争议待处理时冻结发货，裁定后恢复发货")

    a.check("/api/merchant/return-address", dict(recipient="售后", phone="13800000000", location="测试路 2 号"), "PUT")
    buyer.check(me + "/returns", dict(requestId=str(uuid4()), reason="整单寄回"), "PUT")
    rid = buyer.check(f"{ORDERS}?orderId={order}")[0]["returnRequest"]["returnId"]
    path = f"/returns/{rid}"
    a.check(seller + path + "/review", dict(decision="APPROVED"), "PUT")
    buyer.check(me + path + "/shipment", dict(carrier="实验快递", trackingNo="BACK-001"), "PUT")
    assert a.check(SHOP)["pendingInspectionCount"] == 0
    a.check(seller + path + "/receipt", {}, "PUT")
    assert a.check(SHOP)["pendingInspectionCount"] == 1 and b.check(SHOP) == other
    a.check(seller + path + "/inspection", dict(decision="APPROVED"), "PUT")
    done = a.check(SHOP)
    assert done["pendingInspectionCount"] == done["soldOutCount"] == 0
    assert done["summary"] == a.check("/api/merchant/statistics")[0]
    assert done["summary"]["netSales"] == 142 and done["summary"]["refunds"] == 35.5
    assert done["summary"]["refundedOrders"] == 1
    # 单独运行本组时也确保总店数超过四家，覆盖榜单截断及同额排序。
    for _ in range(5 - len(admin.check("/api/admin/statistics"))):
        store(port)
    final = platform(admin)
    assert len(final["topShops"]) == 4 and len(final["recentLogs"]) == 3
    assert final["pendingDisputeCount"] == before["pendingDisputeCount"]
    print("通过　签收待验收、整单退款仅计一次、累计净销售额前四店及最近三条日志")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
