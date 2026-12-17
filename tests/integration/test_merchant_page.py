"""商家订单游标分页。仅连接独立实验库，会创建两家店铺和测试订单。"""
import argparse
from urllib.parse import urlencode
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, ORDERS, Session, new_user, product, store
else:
    from helpers import CART, CHECKOUT, ORDERS, Session, new_user, product, store


SALES = "/api/merchant/orders"
PAGE = SALES + "/page"


def page(seller, **params):
    result = seller.check(PAGE + ("?" + urlencode(params) if params else ""))
    assert set(result) == {"items", "hasMore", "nextCursor"}
    assert isinstance(result["hasMore"], bool)
    if result["hasMore"]:
        assert isinstance(result["nextCursor"], str) and result["nextCursor"]
        assert len(result["items"]) == params.get("limit", 20)
    else:
        assert result["nextCursor"] is None
    return result


def verify(port):
    seller, other, buyer = store(port), store(port), new_user(port)
    admin = Session(port, "shop_admin")
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    assert guest.send(PAGE)[0] == 401 and admin.send(PAGE)[0] == buyer.send(PAGE)[0] == 403
    empty = dict(items=[], hasMore=False, nextCursor=None)
    assert page(seller) == page(seller, state="TO_SHIP") == empty
    for invalid in ("limit=", "limit=0", "limit=51", "limit=-1", "limit=1.5", "limit=abc",
                    "state=", "state=SHIPPED", "state=to_ship", "cursor=", "cursor=not-a-cursor"):
        assert seller.send(PAGE + "?" + invalid)[0] == 400, invalid

    address = buyer.delivery()
    book = product(seller, "翻页本", 12.5, 50)
    pen = product(seller, "翻页笔", 3.5, 10)
    second = product(other, "乙店笔", 5, 10)

    def buy(extra=None):
        lines = [(book, 1, 12.5)]
        if extra:
            lines.append(extra)
        for pid, qty, _ in lines:
            buyer.check(f"{CART}/{pid}", dict(quantity=qty))
        result = buyer.check(CHECKOUT, dict(**address, requestId=str(uuid4()), items=[
            dict(productId=pid, quantity=qty, confirmedPrice=price) for pid, qty, price in lines]))
        buyer.pay(result["groupId"])
        return next(o["orderId"] for o in result["orders"] if o["items"][0]["productId"] == book)

    # 倒序第 20 单有两行商品。相邻的下一单来自一个跨店结算组。
    ids = [buy(), buy(), buy((second, 2, 5)), buy((pen, 2, 3.5))]
    ids.extend(buy() for _ in range(19))
    expected = seller.check(SALES)
    assert [o["orderId"] for o in expected] == ids[::-1]
    first = page(seller)
    assert first["items"] == expected[:20] and first["hasMore"]
    boundary = first["items"][-1]
    assert len(boundary["items"]) == 2 and boundary["orderAmount"] == 19.5
    assert page(seller, limit=50)["items"] == expected
    assert page(seller, limit=23) == dict(items=expected, hasMore=False, nextCursor=None)
    assert seller.check(SALES + "?orderId=" + str(ids[3])) == [boundary]
    assert other.check(SALES + "?orderId=" + str(ids[3])) == []
    own = other.check(SALES)
    assert len(own) == 1 and page(other, shopId=boundary["shopId"])["items"] == own
    token = first["nextCursor"]
    assert other.send(PAGE + "?" + urlencode(dict(cursor=token)))[0] == 400
    assert seller.send(PAGE + "?" + urlencode(dict(cursor=token, state="TO_SHIP")))[0] == 400
    assert seller.send(PAGE + "?" + urlencode(dict(cursor=token + "=")))[0] == 400
    latest = buy()
    assert page(seller, cursor=token) == dict(items=expected[20:], hasMore=False, nextCursor=None)
    assert page(seller, limit=1)["items"][0]["orderId"] == latest
    print("通过　权限与参数、空店、整页和末页、多商品边界、跨店隔离、单号精查、翻页时新增订单")

    # 让最新订单被退款或争议冻结，检验筛选在截取页大小之前完成。
    for order in (latest, ids[-1]):
        buyer.check(f"{ORDERS}/{order}/refund", dict(requestId=str(uuid4()), reason="申请退款"), "PUT")
    seller.check(f"/api/merchant/refunds/{ids[-1]}", dict(decision="REJECTED", rejectionReason="已备货"), "PUT")
    buyer.check(f"{ORDERS}/{ids[-1]}/disputes", dict(kind="DIRECT", evidence="请复核"), "PUT")
    seller.check(f"{SALES}/{ids[-2]}/ship", dict(trackingNo="PAGE-001"), "PUT")
    for frozen in (latest, ids[-1]):
        assert seller.send(f"{SALES}/{frozen}/ship", dict(trackingNo="FROZEN"), "PUT")[0] == 409
    ready = page(seller, state="TO_SHIP")
    end = page(seller, state="TO_SHIP", cursor=ready["nextCursor"])
    assert len(ready["items"]) == 20 and len(end["items"]) == 1 and not end["hasMore"]
    assert ready["items"] + end["items"] == expected[2:]
    assert seller.check("/api/merchant/overview")["toShipCount"] == 21
    assert page(seller, state="TO_SHIP", limit=50)["items"] == expected[2:]
    assert page(seller, limit=50)["items"] == seller.check(SALES)
    print("通过　先排除待审退款、未决争议及已发货订单，分页结果与概览一致")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
