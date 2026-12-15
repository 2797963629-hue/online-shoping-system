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

    address_path = "/api/merchant/return-address"
    settings = dict(recipient="测试售后", phone="13800000000", location=destination)
    assert customer.send(address_path)[0] == 403
    assert put(customer, address_path, **settings) == 403
    assert put(a, address_path, **dict(settings, phone="000")) == 400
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
    assert put(a, seller + path + "/review", decision=approve) == 409
    assert put(a, address_path, **settings) == 204 and a.check(address_path) == settings
    assert not b.check(address_path)["phone"]
    assert put(a, seller + path + "/review", decision=approve) == 204
    assert destination in detail()["returnRequest"]["returnAddress"]
    inspect = lambda: put(a, seller + path + "/inspection", decision=approve)
    assert inspect() == 409
    send()
    assert inspect() == 409
    receipt = lambda: put(a, seller + path + "/receipt")
    assert put(b, seller + path + "/receipt") == 404
    assert parallel(receipt, receipt) == [204, 204]
    assert detail()["returnRequest"]["status"] == "RECEIVED"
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
    assert put(admin, route, decision=approve, note="凭据充分", returnAddress="越权地址") == 400
    proof = route + "/proof"
    assert put(admin, proof, text="补充包裹外观及物流记录") == 204
    assert put(admin, route, decision=approve, note="提前裁定") == 409
    suffix = proof.removeprefix("/api/admin")
    assert put(other, me + suffix, text="越权") == 404
    assert put(b, seller + suffix, text="越权") == 404
    assert put(customer, me + suffix, text="物流显示破损") == 204
    assert put(customer, me + suffix, text="修改") == 409
    assert put(a, seller + suffix, text="打包记录完整") == 204
    assert detail()["dispute"]["merchantProof"] == "打包记录完整"
    case = next(d for d in admin.check(cases) if d["orderId"] == order)
    assert "returnAddress" not in case and case["buyerProof"] == "物流显示破损"
    assert "退货本" in case["items"] and "退货笔" in case["items"]
    assert put(admin, route, decision=approve, note="凭据充分") == 204
    assert put(a, seller + path + "/review", decision=reject, rejectionReason="再次拒绝") == 409
    assert put(a, address_path, **dict(settings, location="搬迁后新地址")) == 204
    assert detail()["returnRequest"]["status"] == "AWAITING_RETURN"
    assert destination in detail()["returnRequest"]["returnAddress"]
    send()
    assert put(a, seller + path + "/receipt") == 204
    assert put(a, seller + path + "/inspection", decision=reject, note="") == 400
    assert put(a, seller + path + "/inspection", decision=reject, note="运输损坏") == 204
    assert summary(a)[2] == 1
    report = detail()["dispute"]
    assert report["kind"] == "INSPECTION" and report["openedByRole"] == "MERCHANT"
    assert report["status"] == "PENDING" and report["evidence"] == "运输损坏"
    route = cases + "/" + str(report["disputeId"])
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
    # 乙店无默认地址。裁定先落地，再由乙店补齐地址，寄回期限从通知顾客时开始。
    order = next(o["orderId"] for o in b.check("/api/merchant/orders") if o["orderStatus"] == "TO_SHIP")
    me, seller = f"{ORDERS}/{order}", f"/api/merchant/orders/{order}"
    assert put(b, seller + "/ship", trackingNo="B-001") == 204
    assert put(customer, me + "/returns", requestId=str(uuid4()), reason="需要退回") == 204
    rid = detail()["returnRequest"]["returnId"]
    assert put(b, seller + f"/returns/{rid}/review", decision=reject, rejectionReason="暂不支持") == 204
    assert put(customer, me + "/disputes", kind="RETURN", returnId=rid, evidence="描述不符") == 204
    route = cases + "/" + str(detail()["dispute"]["disputeId"])
    assert put(admin, route, decision=approve, note="支持寄回") == 204
    waiting = detail()["returnRequest"]
    assert waiting["status"] == "WAIT_ADDRESS" and not waiting["returnAddress"]
    assert put(customer, me + f"/returns/{rid}/shipment", **parcel) == 409
    assert put(b, address_path, **dict(settings, location="乙店仓库")) == 204
    ready = detail()["returnRequest"]
    assert ready["status"] == "AWAITING_RETURN" and "乙店仓库" in ready["returnAddress"]
    assert ready["deadlineAt"] > waiting["deadlineAt"]
    print("通过　商家地址隔离、缺失地址补录、裁决自动执行、快照保护、双方补证与验收复核")
    print("通过　直接退款争议、冻结发货、驳回恢复履约、按店销售退款统计和权限隔离")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
