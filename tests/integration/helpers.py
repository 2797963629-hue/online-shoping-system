"""接口测试共用的会话、并发提交和样例数据工具，默认只访问本机。"""
import json
from concurrent.futures import ThreadPoolExecutor
from http.cookiejar import CookieJar
from threading import Barrier
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPCookieProcessor, HTTPRedirectHandler, ProxyHandler, Request
from uuid import uuid4


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Session:
    def __init__(self, port, user, *, app_host='127.0.0.1'):
        self.base = f"http://{app_host}:{port}"
        self.user = user
        redirects = () if app_host == '127.0.0.1' else (NoRedirect(),)
        self.client = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()), *redirects)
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


def parallel(first, second):
    gate = Barrier(2)

    def submit(action):
        gate.wait(timeout=10)
        return action()

    with ThreadPoolExecutor(2) as pool:
        return list(pool.map(submit, [first, second]))


CART = '/api/me/cart'
ADDRESS = '/api/me/addresses'
CHECKOUT = '/api/checkouts'
ORDERS = '/api/me/orders'
GOODS = '/api/merchant/products'


def new_user(port, *, app_host='127.0.0.1'):
    return register_user(Session(port, 'buyer_lin', app_host=app_host))


def register_user(session):
    login = 'test_' + uuid4().hex[:12]
    session.check('/api/accounts', dict(loginName=login, password='ShopLab2026!'))
    session.user = login
    return session


def store(port, *, app_host='127.0.0.1'):
    shop = new_user(port, app_host=app_host)
    shop.check('/api/me/shop-applications', dict(shopName='乙店' + uuid4().hex[:8],
               introduction='跨店结算验收', requestId=str(uuid4())))
    application = shop.check('/api/me/shop')['application']
    admin = Session(port, 'shop_admin', app_host=app_host)
    admin.check('/api/admin/applications/' + str(application['applicationId']), dict(decision='APPROVED'), 'PUT')
    return shop


def product(seller, name, price, quantity):
    name += uuid4().hex[:6]
    seller.check(GOODS, dict(productName=name, unitPrice=price, categoryId=20))
    items = seller.check('/api/merchant/catalog')['products']
    pid = next(p['productId'] for p in items if p['productName'] == name)
    path = GOODS + '/' + str(pid)
    seller.check(path + '/stock', dict(requestId=str(uuid4()), delta=quantity))
    seller.check(path + '/visibility', dict(active=True), 'PUT')
    return pid
