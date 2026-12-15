"""通过本机 Spring Boot 接口验证两个不同顾客并发购买最后一件商品。"""
import argparse
from urllib.error import URLError
from uuid import uuid4

if __package__:
    from .helpers import Session, parallel
else:
    from helpers import Session, parallel


def verify(port):
    merchant = Session(port, "shop_owner")
    buyers = [Session(port, name) for name in ("buyer_lin", "buyer_zhou")]
    categories = merchant.check("/api/merchant/catalog")["categories"]
    if not categories:
        raise RuntimeError("请在商品管理中先新增一个分类。")
    name = "并发验收-" + uuid4().hex
    merchant.check("/api/merchant/products", {"productName": name, "categoryId": categories[0]["categoryId"], "unitPrice": 1})
    catalog = merchant.check("/api/merchant/catalog")
    product_id = next(p["productId"] for p in catalog["products"] if p["productName"] == name)
    path = f"/api/merchant/products/{product_id}"
    merchant.check(path + "/stock", {"delta": 1, "requestId": str(uuid4())})
    merchant.check(path + "/visibility", {"active": True}, "PUT")
    product_path = f"/products/{product_id}"
    stock = merchant.check(product_path)["stockQty"]
    print(f"测试商品编号 {product_id}，开始库存 {stock} 件，单价 1.00 元。")
    if stock != 1:
        raise RuntimeError("开始库存应为 1，请重新运行。")

    def prepare(buyer):
        payload = {**buyer.delivery(), "productId": product_id, "quantity": 1,
                   "confirmedPrice": 1, "requestId": str(uuid4())}
        return lambda: buyer.send("/api/orders", payload)

    results = parallel(*(prepare(buyer) for buyer in buyers))

    stock = merchant.check(product_path)["stockQty"]
    correct = True
    for buyer, (status, body) in zip(buyers, results):
        orders = [o for o in buyer.check("/api/me/orders") if o["productName"] == name]
        if status == 200:
            buyer.pay(body["groupId"])
            detail = f"成交，订单号 {body['orderId']}"
            correct &= (len(orders) == 1 and orders[0]["orderId"] == body["orderId"]
                        and orders[0]["quantity"] == 1 and orders[0]["orderAmount"] == 1)
        else:
            detail = body.get("detail", "请求失败")
            correct &= status == 409 and "库存不足" in detail and not orders
        print(f"{buyer.user}  HTTP {status}  {detail}；该顾客本商品订单数 {len(orders)}")
    print(f"结束库存 {stock} 件。\n\n复制到 DataGrip 执行：")
    print(f"""SELECT p.product_id, p.stock_qty AS remaining_stock,
       COUNT(i.order_id) AS order_count, COALESCE(SUM(i.quantity), 0) AS sold_qty
FROM shopping_lab.product AS p
LEFT JOIN shopping_lab.order_item AS i ON i.product_id = p.product_id
WHERE p.product_id = {product_id}
GROUP BY p.product_id, p.stock_qty;""")
    if not correct or stock != 0 or sorted(s for s, _ in results) != [200, 409]:
        raise RuntimeError("验收失败，请保留输出并执行上面的 SQL 核对。")
    print("\n验收通过。SQL 预期结果：remaining_stock = 0，order_count = 1，sold_qty = 1。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True, help="独立测试实例的 Spring Boot 端口")
    try:
        verify(parser.parse_args().port)
    except (RuntimeError, URLError, TimeoutError, ValueError) as error:
        raise SystemExit(f"验收未完成：{error}")
