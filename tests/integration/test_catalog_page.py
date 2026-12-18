"""商城分页与分类导航。仅连接独立实验库，创建测试店铺、分类和商品。"""
import argparse
from urllib.parse import urlencode
from uuid import uuid4

if __package__:
    from .helpers import GOODS, Session, store
else:
    from helpers import GOODS, Session, store


PAGE = "/products/page"
CATEGORIES = "/products/categories"
CATALOG = "/api/merchant/catalog"


def page(client, **params):
    return client.check(PAGE + ("?" + urlencode(params) if params else ""))


def compare(client, rows, **params):
    """将旧接口的完整可见集独立筛选、排序，逐页核对所有字段和越界页。"""
    if "categoryId" in params:
        rows = [r for r in rows if r["categoryId"] == params["categoryId"]]
    if params.get("inStock"):
        rows = [r for r in rows if r["stockQty"] > 0]
    order = {
        "stock": lambda r: r["stockQty"] == 0,
        "low": lambda r: r["unitPrice"],
        "high": lambda r: -r["unitPrice"],
    }[params.get("sort", "stock")]
    expected = sorted(rows, key=lambda r: (order(r), r["productId"]))
    size = params.get("pageSize", 24)
    for i in range((len(expected) + size - 1) // size + 1):
        result = page(client, **params, **({"page": i + 1} if i else {}))
        assert result == dict(items=expected[i * size:(i + 1) * size], total=len(expected),
                              page=i + 1, pageSize=size), (params, i + 1)


def verify(port):
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    for bad in ("page=", "page=0", "page=-1", "page=1.2", "page=2147483648", "pageSize=",
                "pageSize=0", "pageSize=101", "pageSize=abc", "pageSize=1&pageSize=2",
                "sort=", "sort=LOW", "sort=stock,low", "inStock=", "inStock=2", "inStock=true",
                "categoryId=", "categoryId=0", "categoryId=-1", "categoryId=x", "categoryId=4294967296"):
        assert guest.send(PAGE + "?" + bad)[0] == 400, bad
    visible = guest.check("/products")
    compare(guest, visible)
    compare(guest, visible, keyword="  ", pageSize=100, inStock=0)
    assert page(guest, page=2147483647, pageSize=100) == dict(
        items=[], page=2147483647, pageSize=100, total=len(visible))
    print("通过　匿名访问、默认参数、非法输入、最大页码及现有可见集整页对照")

    admin = Session(port, "shop_admin")
    buyer = Session(port, "buyer_lin")
    seller, other = store(port), store(port)
    token = uuid4().hex[:10]
    key = "翻页" + token + "%_"
    label = "尾页分类" + token
    admin.check("/api/admin/categories", dict(name=label))
    category = next(c for c in seller.check(CATALOG)["categories"] if c["categoryName"] == label)
    last_category = category["categoryId"]

    def create(owner, name, price, stock, category_id=20, active=True):
        owner.check(GOODS, dict(productName=name, unitPrice=price, categoryId=category_id))
        pid = next(p["productId"] for p in owner.check(CATALOG)["products"] if p["productName"] == name)
        if stock:
            owner.check(f"{GOODS}/{pid}/stock", dict(requestId=str(uuid4()), delta=stock))
        if active:
            owner.check(f"{GOODS}/{pid}/visibility", dict(active=True), "PUT")
        return pid

    # 同名片段中的 % 和 _ 应作普通字符处理。新分类此时只有草稿和被监管商品。
    create(seller, "翻页" + token + "甲乙", 1, 1)
    draft = create(seller, key + "草稿", 1, 1, last_category, active=False)
    blocked = create(seller, key + "限制", 1, 1, last_category)
    admin.check(f"/api/admin/products/{blocked}/moderation", dict(blocked=True, reason="监管测试"), "PUT")
    for client in (guest, buyer, seller, admin):
        compare(client, [], keyword=key)
        assert category not in client.check(CATEGORIES)
        for pid in (draft, blocked):
            assert client.send(f"/products/{pid}")[0] == 404

    ids = []
    for i in range(25):
        # 两店交错，同价跨越分页边界。最低价和最高价都包含缺货商品。
        owner = other if i % 2 else seller
        cid = last_category if i == 24 else (10 if i % 3 == 0 else 20)
        ids.append(create(owner, key + str(i), (5.5, 3, 8)[i % 3], i % 4, cid))
        if i in (0, 23, 24):
            rows = guest.check("/products?" + urlencode(dict(keyword=key)))
            assert [r["productId"] for r in rows] == ids
            compare(guest, rows, keyword=key)
    assert page(guest, keyword=key, page=2)["items"] == [guest.check(f"/products/{ids[-1]}")]
    for sort in ("stock", "low", "high"):
        compare(guest, rows, keyword="  " + key + "  ", sort=sort, pageSize=4)
        compare(guest, rows, keyword=key, sort=sort, categoryId=20, inStock=1, pageSize=3)
    compare(guest, rows, keyword=key, categoryId=last_category, inStock=1)
    compare(guest, rows, keyword=key, pageSize=1)
    print("通过　0、1、24、25 件边界，同价跨页、有货优先、价格升降序、字面关键词和组合筛选")

    full = guest.check("/products")
    compare(guest, full)
    names = {p["categoryId"]: p["categoryName"] for p in full}
    assert names[last_category] == label
    expected = [dict(categoryId=k, categoryName=names[k]) for k in sorted(names)]
    for client in (guest, buyer, seller, admin):
        assert client.check(CATEGORIES) == expected
        compare(client, rows, keyword=key)
    seller.check(f"{GOODS}/{ids[-1]}/visibility", dict(active=False), "PUT")
    compare(guest, rows[:-1], keyword=key)
    assert category not in guest.check(CATEGORIES) and guest.send(f"/products/{ids[-1]}")[0] == 404
    seller.check(f"{GOODS}/{ids[-1]}/visibility", dict(active=True), "PUT")
    shop_id = seller.check(CATALOG)["shop"]["shopId"]
    path = f"/api/admin/shops/{shop_id}"
    admin.check(path, dict(enabled=False, reason="暂停营业测试"), "PUT")
    compare(guest, rows[1::2], keyword=key)
    assert category not in guest.check(CATEGORIES)
    admin.check(path, dict(enabled=True), "PUT")
    assert guest.check(CATEGORIES) == expected
    combined = page(guest, keyword=key, page=2, includeCategories="true")
    assert combined == dict(page(guest, keyword=key, page=2), categories=expected)
    compare(guest, rows, keyword=key)
    # 补货后商品应从缺货组回到有货组，分类和详情继续可查。
    seller.check(f"{GOODS}/{ids[-1]}/stock", dict(requestId=str(uuid4()), delta=1))
    restocked = guest.check(f"/products/{ids[-1]}")
    assert restocked["stockQty"] == 1
    compare(guest, rows[:-1] + [restocked], keyword=key)
    compare(guest, [restocked], keyword=key, categoryId=last_category, inStock=1)
    print("通过　四种身份可见性一致、跨页分类、末页下架、监管限制、暂停和恢复营业")

    # 已有详情、列表与分类的命中项。以下修改后立即查询，不能依赖过期或 SSE 的时机。
    pid = ids[-1]
    path = f"/products/{pid}"
    assert guest.check(path) == restocked
    seller.check(f"{GOODS}/{pid}", dict(productName=restocked["productName"], categoryId=20,
                                        unitPrice=9.25, editVersion=restocked["editVersion"]), "PUT")
    updated = guest.check(path)
    assert updated["unitPrice"] == 9.25 and updated["categoryId"] == 20
    assert page(guest, keyword=key, sort="high")["items"][0] == updated
    assert page(guest, keyword=key, categoryId=last_category, inStock=1)["total"] == 0
    assert category not in guest.check(CATEGORIES)
    moderation = f"/api/admin/products/{pid}/moderation"
    admin.check(moderation, dict(blocked=True, reason="缓存可见性验收"), "PUT")
    assert buyer.send(path)[0] == 404
    assert page(guest, keyword=key, sort="high")["total"] == 24
    admin.check(moderation, dict(blocked=False, reason="恢复可见"), "PUT")
    assert buyer.check(path) == updated
    assert page(guest, keyword=key, sort="high")["total"] == 25
    print("通过　商品改价、换分类、平台限制和恢复后详情与分页立即一致")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
