"""商家商品分页与详情编辑。仅在隔离实例运行，会创建两家店及测试商品。"""
import argparse
from urllib.parse import urlencode
from urllib.request import Request
from uuid import uuid4

if __package__:
    from .helpers import GOODS, Session, new_user, store
else:
    from helpers import GOODS, Session, new_user, store


PAGE = GOODS + "/page"
CATALOG = "/api/merchant/catalog"
METADATA = CATALOG + "?includeProducts=false"


def page(seller, **params):
    return seller.check(PAGE + ("?" + urlencode(params) if params else ""))


def compare(seller, expected, **filters):
    size = filters.get("pageSize", 20)
    for offset in range(0, len(expected) + size, size):
        number = offset // size + 1
        result = page(seller, **filters, **({"page": number} if number > 1 else {}))
        assert result == dict(items=expected[offset:offset + size], total=len(expected),
                              page=number, pageSize=size), (filters, number)


def verify(port):
    seller, other, buyer = store(port), store(port), new_user(port)
    admin = Session(port, "shop_admin")
    guest = Session(port, "buyer_lin")
    guest.check("/api/session", method="DELETE")
    shop = seller.check(CATALOG)["shop"]
    other_shop = other.check(CATALOG)["shop"]
    for path in (PAGE, METADATA):
        assert guest.send(path)[0] == 401
        assert admin.send(path)[0] == buyer.send(path)[0] == 403
        seller.client.addheaders = [("X-Expected-User", str(other_shop["ownerId"]))]
        assert seller.send(path)[0] == 403
        seller.client.addheaders = [("X-Expected-User", str(shop["ownerId"]))]
        with seller.client.open(Request(seller.base + path), timeout=30) as response:
            assert response.headers.get("Cache-Control") == "no-store"
    compare(seller, [])
    for query in ("page=", "page=0", "page=1.5", "page=-1", "page=2147483648", "pageSize=101",
                  "pageSize=0", "pageSize=", "pageSize=1&pageSize=2", "state=OTHER", "state=sold_out",
                  "state=INACTIVE", "state=SHOP_PAUSED", "state=BLOCKED&state=ON_SALE"):
        assert seller.send(PAGE + "?" + query)[0] == 400, query
    print("通过　空店、匿名与角色、旧标签身份保护、禁止缓存、非法参数")

    # 以补充平面字符覆盖 UTF-16 长度与 MySQL utf8mb4 字符数不同的边界。
    prefix = "<b>说明</b>\n"
    description = prefix + "📦" * (2000 - len(prefix))
    specifications = "🌿" * 500
    key = "分页%_"
    base = dict(productName=key + "纸巾", categoryId=20, unitPrice=9.9)
    invalid = [dict(description=description + "!"), dict(specifications=specifications + "!"),
               dict(description=7), dict(specifications=["非文本"])]
    for fields in invalid:
        assert seller.send(GOODS, dict(base, **fields))[0] == 400
    assert page(seller)["total"] == 0
    seller.check(GOODS, dict(base, description=description, specifications=specifications))
    item = page(seller)["items"][0]
    assert item["description"] == description and item["specifications"] == specifications
    pid = item["productId"]
    path = f"{GOODS}/{pid}"

    def current():
        result = page(seller, keyword=pid)
        assert result["total"] == 1
        return result["items"][0]

    edit = dict(base, editVersion=item["editVersion"], unitPrice=11)
    assert other.send(path, edit, "PUT")[0] == 404
    for fields in invalid:
        assert seller.send(path, dict(edit, **fields), "PUT")[0] == 400
    assert current() == item
    seller.check(path, edit, "PUT")
    assert seller.send(path, dict(edit, description="过时"), "PUT")[0] == 409
    updated = current()
    assert updated["unitPrice"] == 11 and updated["editVersion"] == item["editVersion"] + 1
    assert updated["description"] == description and updated["specifications"] == specifications
    seller.check(path, dict(base, editVersion=updated["editVersion"], description=""), "PUT")
    cleared = current()
    assert cleared["description"] == "" and cleared["specifications"] == specifications
    seller.check(path, dict(base, editVersion=cleared["editVersion"], description=description,
                            specifications=""), "PUT")
    assert current()["description"] == description and current()["specifications"] == ""
    print("通过　描述和规格字数边界、非文本拒绝、旧客户端保留原值、空串清空、版本冲突和跨店写保护")

    # 同名跨店。另放一件仅按通配符匹配时才会命中的对照商品。
    other.check(GOODS, base)
    for i in range(20):
        name = key + chr(0x4e00 + i) if i else "分页对照"
        seller.check(GOODS, dict(base, productName=name))
    rows = seller.check(CATALOG)["products"]
    ids = [row["productId"] for row in rows]
    assert len(ids) == 21 and ids == sorted(set(ids))
    seller.check(path + "/stock", dict(delta=3, requestId=str(uuid4())))
    for active in ids[:2]:
        seller.check(f"{GOODS}/{active}/visibility", dict(active=True), "PUT")
    admin.check(f"/api/admin/products/{ids[3]}/moderation", dict(blocked=True, reason="测试限制"), "PUT")
    full = seller.check(CATALOG)
    assert seller.check(METADATA) == dict(full, products=[])
    assert seller.check(CATALOG + "?includeProducts=true") == full
    rows = full["products"]
    assert [r["status"] for r in rows[:4]] == ["ON_SALE", "SOLD_OUT", "INACTIVE", "BLOCKED"]
    assert rows[3]["blockReason"] == "测试限制"
    assert rows[0]["description"] == description and rows[0]["specifications"] == ""
    compare(seller, rows)
    compare(seller, rows, pageSize=100, keyword="  ", state="", shopId=other_shop["shopId"])
    compare(seller, [rows[0], *rows[2:]], keyword=" " + key + " ", pageSize=4)
    compare(seller, [rows[0]], keyword=pid, state="ON_SALE")
    compare(seller, [], keyword=pid, state="BLOCKED")
    compare(other, [], keyword=pid, shopId=shop["shopId"])
    compare(other, other.check(CATALOG)["products"], keyword=key)
    assert page(seller, page=2147483647, pageSize=100) == dict(
        items=[], total=21, page=2147483647, pageSize=100)
    print("通过　旧目录与分页逐项对照、元数据、跨店隔离、编号与字面搜索、组合筛选和末页")

    states = {"OFF_SHELF": "INACTIVE", "ON_SALE": "ON_SALE", "SOLD_OUT": "SOLD_OUT", "BLOCKED": "BLOCKED"}
    for state, status in states.items():
        compare(seller, [row for row in rows if row["status"] == status], state=state, pageSize=5)
    assert seller.check("/api/merchant/overview")["soldOutCount"] == 1
    shop_path = f"/api/admin/shops/{shop['shopId']}"
    admin.check(shop_path, dict(enabled=False, reason="测试停业"), "PUT")
    try:
        assert seller.check(METADATA)["pauseReason"] == "测试停业"
        paused = seller.check(CATALOG)["products"]
        assert all(r["status"] == ("BLOCKED" if r["productId"] == ids[3] else "SHOP_PAUSED") for r in paused)
        compare(seller, paused)
        for state in states:
            compare(seller, [rows[3]] if state == "BLOCKED" else [], state=state)
        assert seller.check("/api/merchant/overview")["soldOutCount"] == 0
    finally:
        admin.check(shop_path, dict(enabled=True), "PUT")
    compare(seller, rows)
    print("通过　下架和平台监管、停业主状态优先级、概览缺货统计与恢复营业")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    verify(parser.parse_args().port)
