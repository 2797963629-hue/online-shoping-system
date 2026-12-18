"""公开店铺、商品详情和监管可见性。仅连接独立测试实例，会新增两家店和商品。"""
import argparse
from urllib.parse import urlencode
from uuid import uuid4

if __package__:
    from .helpers import GOODS, Session, store
else:
    from helpers import GOODS, Session, store


CATALOG = "/api/merchant/catalog"
PAGE = "/products/page"
CATEGORIES = "/products/categories"


def create(owner, name, category, price, stock, active=True, **details):
    owner.check(GOODS, dict(productName=name, unitPrice=price, categoryId=category, **details))
    row = next(p for p in owner.check(CATALOG)["products"] if p["productName"] == name)
    pid = row["productId"]
    if stock:
        owner.check(f"{GOODS}/{pid}/stock", dict(requestId=str(uuid4()), delta=stock))
    if active:
        owner.check(f"{GOODS}/{pid}/visibility", dict(active=True), "PUT")
    return pid


def verify(port):
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    for endpoint in (PAGE, CATEGORIES):
        for value in ("", "0", "-1", "2.5", "x", "4294967296", "1&shopId=2"):
            assert guest.send(f"{endpoint}?shopId={value}")[0] == 400, (endpoint, value)
    assert guest.send("/products/shops/4294967295")[0] == 404
    assert guest.check(PAGE + "?shopId=4294967295")["total"] == 0

    admin, buyer = Session(port, "shop_admin"), Session(port, "buyer_lin")
    seller, other = store(port), store(port)
    catalog = seller.check(CATALOG)
    categories = {c["categoryId"]: c for c in catalog["categories"]}
    first, second = catalog["shop"], other.check(CATALOG)["shop"]
    one, two = first["shopId"], second["shopId"]
    key = "店页" + uuid4().hex[:10]

    def shop_url(shop_id):
        return f"/products/shops/{shop_id}"

    def check_page(shop_id, ids, category_ids, **params):
        query = urlencode(dict(shopId=shop_id, includeCategories="true", **params))
        result = guest.check(PAGE + "?" + query)
        page, size = params.get("page", 1), params.get("pageSize", 24)
        assert result["total"] == len(ids) and (result["page"], result["pageSize"]) == (page, size)
        assert [r["productId"] for r in result["items"]] == ids[(page - 1) * size:page * size]
        for row in result["items"]:
            assert row["shopId"] == shop_id and "description" not in row and "specifications" not in row
        expected = [categories[cid] for cid in category_ids]
        assert result["categories"] == expected
        assert guest.check(f"{CATEGORIES}?shopId={shop_id}") == expected

    draft = create(seller, key + "草稿", 20, 2, 0, active=False, description="未公开")
    assert guest.send(f"/products/{draft}")[0] == 404
    assert guest.send(shop_url(one))[0] == 404
    check_page(one, [], [])
    description = "<b>原文</b>\n".ljust(1999, "笔") + "📙"
    specifications = "规格" * 250
    assert len(description) == 2000 and len(specifications) == 500
    a = create(seller, key + "甲", 20, 6, 3, description=description, specifications=specifications)
    b = create(other, key + "乙", 10, 2, 0, description="另一店")
    c = create(seller, key + "丙", 10, 1, 0)
    d = create(seller, key + "丁", 20, 6, 2)
    for shop in (first, second):
        expected = {k: shop[k] for k in ("shopId", "shopName", "introduction")}
        for user in (guest, buyer, seller, admin):
            assert user.check(shop_url(shop["shopId"])) == expected
    for _ in range(2):
        check_page(one, [a, d, c], [10, 20])
        check_page(two, [b], [10])
        assert guest.check(PAGE + "?" + urlencode(dict(keyword=key)))["total"] == 4
    for page in (1, 2, 3):
        check_page(one, [c, a, d], [10, 20], page=page, pageSize=2, sort="low")
    check_page(one, [a, d, c], [10, 20], sort="high")
    check_page(one, [a, d], [10, 20], keyword=key, categoryId=20, inStock=1, sort="high")
    check_page(one, [], [10, 20], keyword=key + "乙")
    check_page(two, [], [10], inStock=1)
    visible = guest.check("/products?" + urlencode(dict(keyword=key)))
    assert [r["productId"] for r in visible] == [a, b, c, d]
    assert all("description" not in r and "specifications" not in r for r in visible)
    assert guest.check(f"/products/{c}") == visible[2]
    print("通过　店铺资料最小公开范围、跨店隔离、分类与分页排序、缺货、旧商品兼容")

    detail_path = f"/products/{a}"
    item = guest.check(detail_path)
    assert item == dict(visible[0], description=description, specifications=specifications)
    review = "/api/admin/products?" + urlencode(dict(shopId=one, keyword=key + "甲"))
    assert guest.send(review)[0] == 401
    for user in (buyer, seller, other):
        assert user.send(review)[0] == 403
    entry, = admin.check(review)["items"]
    assert (entry["description"], entry["specifications"]) == (description, specifications)
    edit = dict(productName=key + "甲", categoryId=20, unitPrice=5, editVersion=item["editVersion"])
    assert other.send(f"{GOODS}/{a}", edit, "PUT")[0] == 404
    for bad in (dict(description=description + "长"), dict(specifications=specifications + "长")):
        assert seller.send(f"{GOODS}/{a}", dict(edit, **bad), "PUT")[0] == 400
    seller.check(f"{GOODS}/{a}", edit, "PUT")
    after = guest.check(detail_path)
    assert after["unitPrice"] == 5 and after["description"] == description and after["specifications"] == specifications
    seller.check(f"{GOODS}/{a}", dict(edit, editVersion=after["editVersion"],
                                      description="更正\n第二行", specifications=""), "PUT")
    revised = guest.check(detail_path)
    assert revised["description"] == "更正\n第二行" and not revised.get("specifications")
    assert admin.check(review)["items"][0]["description"] == "更正\n第二行"
    print("通过　详情及监管字段、长度边界、越权、旧请求保留原文、编辑后立即回读")

    def hidden():
        for user in (guest, other, admin):
            assert user.send(shop_url(two))[0] == 404
            assert user.send(f"/products/{b}")[0] == 404
        check_page(two, [], [])
        check_page(one, [a, d, c], [10, 20])

    moderation = f"/api/admin/products/{b}/moderation"
    admin.check(moderation, dict(blocked=True, reason="店铺可见性验收"), "PUT")
    hidden()
    admin.check(moderation, dict(blocked=False), "PUT")
    check_page(two, [b], [10])
    assert guest.check(f"/products/{b}")["description"] == "另一店"
    admin.check(f"/api/admin/shops/{two}", dict(enabled=False, reason="停业验收"), "PUT")
    hidden()
    admin.check(f"/api/admin/shops/{two}", dict(enabled=True), "PUT")
    assert guest.check(shop_url(two))["shopName"] == second["shopName"]
    check_page(two, [b], [10])
    other.check(f"{GOODS}/{b}/visibility", dict(active=False), "PUT")
    hidden()
    other.check(f"{GOODS}/{b}/visibility", dict(active=True), "PUT")
    other.check(f"{GOODS}/{b}/stock", dict(requestId=str(uuid4()), delta=1))
    check_page(two, [b], [10], inStock=1)
    assert guest.check(f"/products/{b}")["stockQty"] == 1
    print("通过　监管、停业、下架及恢复后店铺介绍、分类、分页、详情及时同步")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
