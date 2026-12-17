"""100 种商品同店结算，验证行数、幂等、库存及提交后通知。仅在独立测试库运行。"""
import argparse
from contextlib import closing
from time import sleep
from uuid import uuid4

if __package__:
    from .helpers import CART, CHECKOUT, ORDERS, new_user, parallel, product, store
    from .test_events import Stream
else:
    from helpers import CART, CHECKOUT, ORDERS, new_user, parallel, product, store
    from test_events import Stream


def stock(seller):
    return {row["productId"]: row["stockQty"] for row in seller.check("/api/merchant/catalog")["products"]}


def order_logs(seller, order):
    path = "/api/merchant/stock-logs"
    result, before = [], None
    while True:
        page = seller.check(path if before is None else f"{path}?before={before}")
        result.extend(row for row in page if row["orderId"] == order)
        if len(page) < 50:
            return result
        last = page[-1]["logId"]
        assert before is None or last < before
        before = last


def verify(port):
    seller, buyer, other = store(port), new_user(port), new_user(port)
    address = buyer.delivery()
    ids = [product(seller, f"批量商品{i}", 1.25, 6) for i in range(100)]
    selected = {pid: 1 + i % 3 for i, pid in enumerate(ids)}
    lines = [dict(productId=pid, quantity=qty, confirmedPrice=1.25) for pid, qty in selected.items()]
    keep = product(seller, "保留商品", 5, 5)
    buyer.check(f"{CART}/{keep}", dict(quantity=2))
    other.check(f"{CART}/{ids[0]}", dict(quantity=1))
    for pid, qty in selected.items():
        buyer.check(f"{CART}/{pid}", dict(quantity=qty))
    own_cart = buyer.check(CART)
    before = stock(seller)
    payload = dict(**address, requestId=str(uuid4()), items=lines)
    lookup = CHECKOUT + "/" + payload["requestId"]
    with closing(Stream(buyer, "customer")) as customer, closing(Stream(seller, "merchant")) as merchant:
        too_many = lines + [dict(productId=keep, quantity=2, confirmedPrice=5)]
        assert buyer.send(CHECKOUT, dict(payload, items=too_many))[0] == 400
        assert buyer.send(CHECKOUT, dict(payload, items=lines[:-1] + [lines[0]]))[0] == 400
        stale = lines[:-1] + [dict(lines[-1], quantity=2)]
        assert buyer.send(CHECKOUT, dict(payload, items=stale))[0] == 409
        assert buyer.send(lookup)[0] == 404 and buyer.check(ORDERS) == []
        assert buyer.check(CART) == own_cart and stock(seller) == before
        sleep(0.15)
        assert customer.inbox.empty() and merchant.inbox.empty()

        # 相同请求号按相反顺序同时结算。通过请求号查询模拟首个响应丢失。
        results = parallel(lambda: buyer.check(CHECKOUT, payload),
                           lambda: buyer.check(CHECKOUT, dict(payload, items=lines[::-1])))
        receipt = buyer.check(lookup)
        assert results[0] == results[1] == receipt
        customer.expect("orders cart")
        merchant.expect("orders products")
        assert len(receipt["orders"]) == 1 and receipt["totalAmount"] == sum(selected.values()) * 1.25
        order = receipt["orders"][0]
        oid = order["orderId"]
        assert order["orderAmount"] == receipt["totalAmount"] and len(order["items"]) == 100
        assert {row["productId"]: row["quantity"] for row in order["items"]} == selected
        assert all(row["salePrice"] == 1.25 for row in order["items"])
        assert buyer.check(ORDERS) == [order]
        assert buyer.send(CHECKOUT, dict(payload, items=stale))[0] == 409
        assert buyer.send(CHECKOUT, dict(payload, items=lines[:-1]))[0] == 409
        assert other.send(lookup)[0] == 404
        assert buyer.check(CART) == [row for row in own_cart if row["productId"] == keep]
        # 购物车关联实时库存。另一位顾客的商品和件数不变，可用库存随本次预占减少。
        other_cart = other.check(CART)
        assert [(row["productId"], row["quantity"]) for row in other_cart] == [(ids[0], 1)]
        assert other_cart[0]["stockQty"] == before[ids[0]] - selected[ids[0]]
        after = stock(seller)
        assert after == {pid: qty - selected.get(pid, 0) for pid, qty in before.items()}
        logs = order_logs(seller, oid)
        assert len(logs) == 100 and {row["productId"] for row in logs} == set(ids)
        for row in logs:
            pid = row["productId"]
            assert row["changeType"] == "RESERVE"
            assert (row["beforeQty"], row["delta"], row["afterQty"]) == (before[pid], -selected[pid], after[pid])
        assert customer.inbox.empty() and merchant.inbox.empty()
        print("通过　100 种商品、逆序同号并发、冲突不落单、按号恢复、未选商品和他人购物车保留")

        cancel = f"/api/me/groups/{receipt['groupId']}/cancel"
        buyer.check(cancel, {}, "PUT")
        buyer.check(cancel, {}, "PUT")
        customer.expect("orders")
        merchant.expect("orders products")
        assert stock(seller) == before
        releases = [row for row in order_logs(seller, oid) if row["changeType"] == "RELEASE"]
        assert len(releases) == 100 and {row["productId"]: row["delta"] for row in releases} == selected
        assert customer.inbox.empty() and merchant.inbox.empty()
        print("通过　逐行预占、单次释放、库存守恒和提交后合并通知")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
