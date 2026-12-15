"""第五轮售后、争议和销售统计。只对独立测试库运行。"""
import argparse
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, ORDERS, Session, new_user, parallel, product, store
else:
    from helpers import CART, CHECKOUT, ORDERS, Session, new_user, parallel, product, store


def put(user, path, **data):
    return user.send(path, data, "PUT")[0]


def verify(port):
    a, b = store(port), store(port)
    customer, other, admin = new_user(port), new_user(port), Session(port, "shop_admin")
    address = customer.delivery()
    book, pen, cable = product(a, "退货本", 12.5, 50), product(a, "退货笔", 3.5, 50), product(b, "线", 9, 50)
    rows = [(book, 2, 12.5), (pen, 3, 3.5), (cable, 1, 9)]
    queue = "/api/merchant/returns"
    cases = "/api/admin/disputes"
    stats = "/api/merchant/statistics"
    approve, reject = "APPROVED", "REJECTED"
    destination = "甲店售后部，测试路 5 号"
    parcel = dict(carrier="实验快递", trackingNo="RETURN-123")
    assert customer.send(cases)[0] == a.send(cases)[0] == customer.send(stats)[0] == 403
    assert a.send("/api/admin/statistics")[0] == 403

    def stock():
        return [customer.check("/products/" + str(pid))["stockQty"] for pid, _, _ in rows]

    def summary(seller):
        result = seller.check(stats + "?shopId=1")
        assert len(result) == 1
        row = result[0]
        assert row in admin.check("/api/admin/statistics")
        return [row[k] for k in ("paidOrders", "sales", "refundedOrders", "refunds", "netSales")]

    def buy(ship=True):
        for pid, count, _ in rows:
            customer.check(f"{CART}/{pid}", dict(quantity=count))
        result = customer.check(CHECKOUT, dict(**address, requestId=str(uuid4()), items=[
            dict(productId=pid, quantity=count, confirmedPrice=price) for pid, count, price in rows]))
        order = next(o["orderId"] for o in result["orders"] if len(o["items"]) == 2)
        shop_path = f"/api/merchant/orders/{order}"
        me = f"{ORDERS}/{order}"
        assert put(customer, me + "/returns", requestId=str(uuid4()), reason="尚未付款") == 409
        customer.pay(result["groupId"])
        if ship:
            assert put(a, shop_path + "/ship", trackingNo="OUT-123") == 204
        return order, me, shop_path

    def detail():
        return customer.check(f"{ORDERS}?orderId={order}")[0]

    def apply():
        payload = dict(requestId=str(uuid4()), reason="整单退回")
        submit = lambda: put(customer, me + "/returns", **payload)
        assert parallel(submit, submit) == [204, 204]
        assert put(customer, me + "/returns", requestId=payload["requestId"], reason="改动") == 409
        current = detail()["returnRequest"]
        assert current["refundAmount"] == 35.5 and current["status"] == "REQUESTED"
        return "/returns/" + str(current["returnId"])

    def send():
        assert put(customer, me + path + "/shipment", carrier="实验快递", trackingNo="***") == 400
        assert put(customer, me + path + "/shipment", **parcel) == 204
        assert put(customer, me + path + "/shipment", **parcel) == 204
        assert put(customer, me + path + "/shipment", carrier="其他", trackingNo="CHANGE") == 409
        assert put(customer, me + path + "/withdraw") == 409

    def dispute(kind):
        info = detail()["returnRequest"]
        data = dict(kind=kind, evidence="附订单号和收寄凭证", returnId=info["returnId"] if info else None)
        submit = lambda: put(customer, me + "/disputes", **data)
        assert put(other, me + "/disputes", **data) == 404
        assert parallel(submit, submit) == [204, 204]
        record = next(d for d in admin.check(cases) if d["orderId"] == order and d["kind"] == kind)
        assert record["amount"] == 35.5 and record["status"] == "PENDING"
        route = cases + "/" + str(record["disputeId"])
        assert put(a, route, decision=approve, note="越权") == 403
        assert put(admin, route, decision=approve, note=" ") == 400
        return route

    assert summary(a) == [0] * 5
    order, me, seller = buy()
    assert summary(a) == [1, 35.5, 0, 0, 35.5]
    assert put(other, me + "/returns", requestId=str(uuid4()), reason="越权") == 404
    assert put(customer, me + "/returns", requestId=str(uuid4()), reason="部分", quantity=1) == 400
    assert put(customer, me + "/returns", requestId=str(uuid4()), reason="  ") == 400
    old = apply()
    assert put(customer, me + "/receive") == 409
    assert put(customer, me + old + "/withdraw") == 204
    path = apply()
    assert path != old
    assert put(a, seller + old + "/review", decision=approve, returnAddress=destination) == 409
    assert put(b, seller + path + "/review", decision=approve, returnAddress=destination) == 404
    assert not b.check(queue) and len(a.check(queue)[0]["items"]) == 2
    assert put(customer, me + path + "/shipment", **parcel) == 409
    assert put(a, seller + path + "/review", decision=approve, returnAddress=" ") == 400
    assert put(a, seller + path + "/review", decision=approve, returnAddress=destination) == 204
    inspect = lambda: put(a, seller + path + "/inspection", decision=approve)
    assert inspect() == 409
    send()
    assert stock() == [48, 47, 49] and summary(a)[2] == 0
    assert put(b, seller + path + "/inspection", decision=approve) == 404
    assert parallel(inspect, inspect) == [204, 204]
    assert stock() == [50, 50, 49] and summary(a) == [1, 35.5, 1, 35.5, 0]
    assert detail()["orderStatus"] == "REFUNDED" and detail()["returnRequest"]["trackingNo"] == parcel["trackingNo"]
    assert put(a, seller + path + "/inspection", decision=reject, note="改判") == 409
    for pid in (book, pen):
        logs = a.check("/api/merchant/stock-logs?productId=" + str(pid))
        assert [r["changeType"] for r in logs if r["orderId"] == order] == ["REFUND", "RESERVE"]
    print("通过　跨店多商品整单退货、撤销重提、物流校验、并发验收和逐行一次回补")

    order, me, seller = buy()
    assert put(customer, me + "/receive") == 204
    path = apply()
    assert put(a, seller + path + "/review", decision=reject, rejectionReason="缺少凭据") == 204
    route = dispute("RETURN")
    assert put(admin, route, decision=approve, note="凭据充分") == 400
    assert put(admin, route, decision=approve, note="凭据充分", returnAddress=destination) == 204
    assert detail()["returnRequest"]["status"] == "AWAITING_RETURN"
    send()
    assert put(a, seller + path + "/inspection", decision=reject, note="") == 400
    assert put(a, seller + path + "/inspection", decision=reject, note="运输损坏") == 204
    assert summary(a)[2] == 1
    route = dispute("INSPECTION")
    decide = lambda: put(admin, route, decision=approve, note="核实运输损坏，支持买家")
    assert parallel(decide, decide) == [204, 204]
    assert put(admin, route, decision=reject, note="重复决定") == 409
    assert stock() == [48, 47, 48] and summary(a) == [2, 71, 2, 71, 0]
    assert detail()["orderStatus"] == "REFUNDED" and detail()["dispute"]["status"] == approve
    print("通过　已完成订单、平台同意寄回、验收失败、平台裁定退款且不计入可售库存")

    for result in (approve, reject):
        order, me, seller = buy(False)
        first = dict(requestId=str(uuid4()), reason="申请直接退款")
        assert put(customer, me + "/refund", **first) == 204
        prior = detail()["refundId"]
        withdraw = me + "/refund/" + str(prior) + "/withdraw"
        assert put(other, withdraw) == 404
        assert put(customer, withdraw) == put(customer, withdraw) == 204
        assert put(customer, me + "/refund", **first) == 204 and detail()["refundStatus"] is None
        assert put(customer, me + "/refund", requestId=str(uuid4()), reason="重新申请") == 204
        current = detail()["refundId"]
        review = "/api/merchant/refunds/" + str(order)
        assert put(a, review, refundId=prior, decision=approve) == 409
        assert put(a, review, decision=approve) == 409
        assert put(a, review, refundId=current, decision=reject, rejectionReason="已备货") == 204
        route = dispute("DIRECT")
        assert put(a, seller + "/ship", trackingNo="WAIT") == 409
        assert put(admin, route, decision=result, note="已核实双方凭证") == 204
        assert put(a, seller + "/ship", trackingNo="RETRY") == (409 if result == approve else 204)
    assert summary(a) == [4, 142, 3, 106.5, 35.5] and summary(b) == [4, 36, 0, 0, 36]
    assert stock() == [46, 44, 46]
    print("通过　直接退款争议、冻结发货、驳回恢复履约、按店销售退款统计和权限隔离")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
