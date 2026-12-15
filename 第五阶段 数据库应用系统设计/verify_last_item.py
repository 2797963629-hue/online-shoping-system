"""通过本机 Spring Boot 接口验证两个不同顾客并发购买最后一件商品。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from http.cookiejar import CookieJar
import json
from threading import Barrier
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, HTTPCookieProcessor, ProxyHandler, Request
from uuid import uuid4


class Session:
    def __init__(self, port, user):
        self.base = f"http://127.0.0.1:{port}"
        self.user = user
        self.client = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
        self.check("/api/session", {"loginName": user, "password": "ShopLab2026!"})

    def pay(self, group_id):
        self.check(f"/api/me/groups/{group_id}/pay", {}, "PUT")

    def delivery(self):
        path = "/api/me/addresses"
        addresses = self.check(path)
        if not addresses:
            self.check(path, {"recipient": "实验顾客", "phone": "13800000000", "location": "测试路 1 号"})
            addresses = self.check(path)
        return {k: addresses[0][k] for k in ("addressId", "revision")}

    def send(self, path, body=None, method=None):
        data = None if body is None else json.dumps(body).encode("utf-8")
        request = Request(self.base + path, data=data, method=method,
                          headers={"Content-Type": "application/json", "Accept": "application/json, application/problem+json"})
        try:
            response = self.client.open(request, timeout=30)
        except HTTPError as error:
            response = error
        with response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else {}

    def check(self, path, body=None, method=None):
        status, result = self.send(path, body, method)
        if not 200 <= status < 300:
            raise RuntimeError(f"{self.user} 访问 {path} 返回 HTTP {status}。{result.get('detail', '')}")
        return result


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

    gate = Barrier(len(buyers))

    def buy(buyer):
        payload = {**buyer.delivery(), "productId": product_id, "quantity": 1, "confirmedPrice": 1, "requestId": str(uuid4())}
        gate.wait(timeout=10)
        return buyer.send("/api/orders", payload)

    with ThreadPoolExecutor(max_workers=len(buyers)) as pool:
        results = list(pool.map(buy, buyers))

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
    parser.add_argument("--port", type=int, default=8080, help="本机 Spring Boot 端口，默认 8080")
    try:
        verify(parser.parse_args().port)
    except (RuntimeError, URLError, TimeoutError, ValueError) as error:
        raise SystemExit(f"验收未完成：{error}")
