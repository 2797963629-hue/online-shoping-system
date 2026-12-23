"""GG-054 本机购物实验库扩容。先停写、备份并单独完成迁移 14，再运行
python -B database/demo/expand_catalog.py --port PORT [--extra PATH]
使用 SHOP_DB_USER、SHOP_DB_PASSWORD，依赖 PyMySQL 和 Pillow。
整批提交后，重跑仅核对期初流水和归属，返回 SKIPPED_ALREADY_LOADED。
"""
import argparse
import csv
import hashlib
import io
import os
import re
import sys
from collections import Counter
from decimal import Decimal
from pathlib import Path
from zipfile import BadZipFile, ZipFile

CATALOG = Path(__file__).resolve().parent / "catalog"
OPENING_REASON = "GG-054 千件商品期初库存"
MAX_IMAGE = 2 * 1024 * 1024
SHOPS = "login_name,shop_name,introduction,recipient,phone,location"
PRODUCTS = "source_id,image_id,login_name,category_name,product_name,unit_price,stock_qty,description,specifications"
LEGACY = "shop_name,product_name,image_id,description,specifications"
LIMITS = {"login_name": 64, "shop_name": 64, "introduction": 300, "recipient": 40,
          "phone": 24, "location": 220, "category_name": 80, "product_name": 120,
          "description": 2000, "specifications": 500}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def read_csv(path, header):
    with path.open(encoding="utf-8-sig", newline="") as file:
        reader = csv.DictReader(file, strict=True)
        check(reader.fieldnames == header.split(","), "CSV 表头不匹配")
        rows = list(reader)
    for line, row in enumerate(rows, 2):
        check(None not in row, f"第 {line} 行列数不符")
        for key, value in row.items():
            if header == LEGACY and key == "image_id" and value == "":
                continue
            check(value and value.strip() and "\0" not in value and len(value) <= LIMITS.get(key, 255),
                  f"第 {line} 行 {key} 空白或超长")
        if row.get("image_id"):
            check(re.fullmatch(r"[A-Za-z0-9+_-]+", row["image_id"]), f"第 {line} 行图片编号不合法")
    return rows


def unique(rows, key):
    values = [row[key].strip().casefold() for row in rows if row[key]]
    check(len(values) == len(set(values)), f"清单中 {key} 重复")


def manifest(directory):
    shops = read_csv(directory / "shops.csv", SHOPS)
    products = read_csv(directory / "products.csv", PRODUCTS)
    check(len(shops) == 33 and len(products) == 892, "应提供 33 家店铺及 892 件候选商品")
    unique(shops, "login_name")
    unique(shops, "shop_name")
    unique(products, "source_id")
    unique(products, "image_id")
    unique(products, "product_name")
    owners = {s["login_name"] for s in shops}
    check(all(len(s["phone"].strip()) >= 7 for s in shops), "退货电话过短")
    for i, p in enumerate(products, 2):
        price = p["unit_price"]
        qty = p["stock_qty"]
        check(p["login_name"] in owners, f"商品第 {i} 行店主不存在")
        check(re.fullmatch(r"[0-9]{1,10}(?:\.[0-9]{1,2})?", price) and Decimal(price) > 0,
              f"商品第 {i} 行价格无效")
        check(re.fullmatch(r"[0-9]{1,10}", qty) and 0 < int(qty) <= 2147483647, f"商品第 {i} 行库存无效")
    check({p["login_name"] for p in products[:889]} == owners, "部分店铺无商品")
    return shops, products


def decode_jpeg(data):
    from PIL import Image
    try:
        with Image.open(io.BytesIO(data)) as image:
            w, h = image.size
            check(image.format == "JPEG" and max(w, h) <= 4096 and w*h <= 12_000_000, "图片格式或尺寸不符")
            image.load()
    except (OSError, Image.DecompressionBombError) as error:
        raise ValueError("JPEG 无法解码") from error


def validate_photo(data, seen):
    check(data and len(data) <= MAX_IMAGE and data.startswith(b"\xff\xd8") and data.endswith(b"\xff\xd9"),
          "主图缺失、格式错误或超过 2 MiB")
    digest = hashlib.sha256(data).digest()
    check(digest not in seen, "商品主图重复")
    decode_jpeg(data)
    seen.add(digest)


def read_photo(images, image_id, local=None):
    check(image_id, "旧品缺少主图且清单未提供补图")
    name = image_id + ".jpg"
    if local is not None:
        path = local.parent / name
        check(path.is_file() and not path.is_symlink(), "本机补充图缺失或不是普通文件")
        with path.open("rb") as file:
            return file.read(MAX_IMAGE + 1)
    try:
        with images.open(name) as file:
            return file.read(MAX_IMAGE + 1)
    except KeyError as error:
        raise ValueError("图片包中缺少主图") from error


def already_loaded(cur, products):
    # 期初数量不受销售影响。批次规模写入标记，防止 892 件少了末 3 件时被当成 889 件。
    cur.execute("""
        SELECT l.reason,l.product_id,l.shop_id,p.shop_id,u.login_name,l.before_qty,l.delta,l.after_qty
        FROM stock_log l LEFT JOIN product p ON p.product_id=l.product_id
        LEFT JOIN shop s ON s.shop_id=l.shop_id LEFT JOIN user_account u ON u.user_id=s.owner_id
        WHERE l.change_type='OPENING' AND l.reason LIKE %s
    """, (OPENING_REASON + "%",))
    logs = cur.fetchall()
    if not logs:
        return False
    count = len(logs)
    check(889 <= count <= 892 and len({row[1] for row in logs}) == count, "期初批次不完整或流水重复")
    expected = Counter((p["login_name"], int(p["stock_qty"])) for p in products[:count])
    actual = Counter()
    for reason, _, shop, owner_shop, login, before, delta, after in logs:
        check(reason == f"{OPENING_REASON}/{count}" and shop == owner_shop and before == 0 and delta == after,
              "期初流水批次、归属或数量异常")
        actual[login, after] += 1
    check(actual == expected, "期初流水与店主或清单不一致")
    return True


def patch_legacy(cur, images, original, legacy, extra, seen):
    # 使用加锁读得到的值判空，仅对实际缺项发出 UPDATE，每件商品最多加一次版本。
    for product_id, shop, name, photo, description, specs in original:
        row, local = legacy[shop, name]
        fields = {}
        if not photo:
            photo = read_photo(images, row["image_id"], extra if local else None)
            fields["image_data"] = photo
        validate_photo(photo, seen)
        if not (description or "").strip():
            fields["description"] = row["description"]
        if not (specs or "").strip():
            fields["specifications"] = row["specifications"]
        if fields:
            assignments = ",".join(key + "=%s" for key in fields)
            cur.execute(f"UPDATE product SET {assignments},edit_version=edit_version+1 WHERE product_id=%s",
                        (*fields.values(), product_id))
            check(cur.rowcount == 1, "旧品补缺失败")


def verify(cur, stores, products, count, shop_count, orders):
    cur.execute("""SELECT (SELECT COUNT(*) FROM product),(SELECT COUNT(*) FROM shop),
                          (SELECT COUNT(*) FROM category),(SELECT COUNT(*) FROM sales_order),
                          (SELECT COUNT(*) FROM product WHERE COALESCE(LENGTH(image_data),0)=0
                            OR TRIM(COALESCE(description,''))='' OR TRIM(COALESCE(specifications,''))='')""")
    check(cur.fetchone() == (1000, shop_count + 33, 18, orders, 0), "商品、店铺、分类、详情或历史订单数量异常")
    cur.execute("""
        SELECT v.shop_id,COUNT(*) FROM v_active_product v
        JOIN stock_log l ON l.shop_id=v.shop_id AND l.product_id=v.product_id
        JOIN shop s ON s.shop_id=v.shop_id
        JOIN user_role c ON c.user_id=s.owner_id AND c.role_code='customer'
        JOIN user_role m ON m.user_id=s.owner_id AND m.role_code='merchant'
        JOIN shop_return_address a ON a.shop_id=s.shop_id
        WHERE l.change_type='OPENING' AND l.reason=%s AND v.stock_qty=l.after_qty AND v.stock_qty>0
          AND v.has_image=1 AND TRIM(a.recipient)<>'' AND TRIM(a.location)<>'' AND TRIM(a.phone)<>''
        GROUP BY v.shop_id
    """, (f"{OPENING_REASON}/{count}",))
    check(dict(cur.fetchall()) == Counter(stores[p["login_name"]] for p in products[:count]),
          "新店商品、库存、角色或退货地址异常")
    check(already_loaded(cur, products), "期初流水缺失")


def load(cur, directory, extra, shops, products):
    if already_loaded(cur, products):
        return "SKIPPED_ALREADY_LOADED"
    public = read_csv(directory / "legacy.csv", LEGACY)
    private = read_csv(extra, LEGACY) if extra else []
    check(len(public) == 108 and len(private) <= 3, "旧品清单必须为 108 件，另可补充最多 3 件")
    legacy = {(p["shop_name"], p["product_name"]): (p, False) for p in public}
    legacy.update({(p["shop_name"], p["product_name"]): (p, True) for p in private})
    check(len(legacy) == len(public) + len(private), "旧品店名与商品名组合重复")
    unique(public + private + products, "image_id")
    unique(public + private + products, "product_name")

    cur.execute("SELECT COUNT(*) FROM product")
    check(cur.fetchone()[0] == len(legacy), "旧品总数与清单不一致，请核对 --extra")
    cur.execute("""SELECT p.product_id,s.shop_name,p.product_name,p.image_data,p.description,p.specifications
                   FROM product p JOIN shop s ON s.shop_id=p.shop_id FOR UPDATE""")
    original = cur.fetchall()
    check(len(original) == len(legacy) and {(r[1], r[2]) for r in original} == set(legacy),
          "旧品店名或商品名无法一一对应")
    count = 1000 - len(original)
    cur.execute("SELECT COUNT(*) FROM sales_order")
    orders = cur.fetchone()[0]
    cur.execute("SELECT shop_name FROM shop FOR UPDATE")
    existing = cur.fetchall()
    allowed_shops = {108: (6,), 111: (7,)}.get(len(original), (6, 7))
    check(len(existing) in allowed_shops, "原有店铺数与旧品基线不符")
    check(not {r[0].casefold() for r in existing}.intersection(s["shop_name"].casefold() for s in shops),
          "新店名称已被占用")
    placeholders = ",".join(["%s"] * len(shops))
    cur.execute(f"SELECT user_id FROM user_account WHERE login_name IN ({placeholders}) FOR UPDATE",
                tuple(s["login_name"] for s in shops))
    check(cur.fetchone() is None, "新店登录名已被占用")
    cur.execute("SELECT category_name,category_id FROM category FOR UPDATE")
    categories = dict(cur.fetchall())
    new_names = {p["category_name"] for p in products[:count]} - categories.keys()
    check(len(categories) == 8 and len(new_names) == 10, "分类应从 8 个增加到 18 个")

    if __package__:
        from .import_catalog import add_shop
    else:
        from import_catalog import add_shop

    with ZipFile(directory / "images.zip") as images:
        check(len(images.namelist()) == len(set(images.namelist())), "图片包中存在同名文件")
        seen = set()
        patch_legacy(cur, images, original, legacy, extra, seen)
        for name in sorted(new_names):
            cur.execute("INSERT INTO category(category_name) VALUES (%s)", (name,))
            categories[name] = cur.lastrowid
        stores = {s["login_name"]: add_shop(cur, s) for s in shops}
        for index, p in enumerate(products):
            photo = read_photo(images, p["image_id"])
            validate_photo(photo, seen)
            if index >= count:
                continue
            store = stores[p["login_name"]]
            qty = int(p["stock_qty"])
            cur.execute("""
                INSERT INTO product(shop_id,category_id,product_name,unit_price,stock_qty,is_active,
                                    image_data,description,specifications)
                VALUES (%s,%s,%s,%s,%s,1,%s,%s,%s)
            """, (store, categories[p["category_name"]], p["product_name"], p["unit_price"], qty,
                  photo, p["description"], p["specifications"]))
            cur.execute("""
                INSERT INTO stock_log(shop_id,product_id,change_type,before_qty,delta,after_qty,reason)
                VALUES (%s,%s,'OPENING',0,%s,%s,%s)
            """, (store, cur.lastrowid, qty, qty, f"{OPENING_REASON}/{count}"))
    verify(cur, stores, products, count, len(existing), orders)
    return f"IMPORTED 33 shops, 10 categories, {count} products"


def import_catalog(db, directory=CATALOG, extra=None):
    """由调用方提供专用连接。数据脚本不执行 DDL，也不接管已有账号或店铺。"""
    directory = Path(directory)
    shops, products = manifest(directory)
    db.begin()
    try:
        with db.cursor() as cur:
            result = load(cur, directory, Path(extra) if extra else None, shops, products)
        db.commit()
        return result
    except BaseException:
        db.rollback()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True, help="本机 MySQL 端口")
    parser.add_argument("--extra", type=Path, help="补充旧品清单，私有 JPEG 放在此 CSV 同目录")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口必须在 1 至 65535 之间")
    user = os.getenv("SHOP_DB_USER")
    password = os.getenv("SHOP_DB_PASSWORD")
    if not user or password is None:
        parser.error("请设置 SHOP_DB_USER 和 SHOP_DB_PASSWORD")
    try:
        import pymysql
        with pymysql.connect(host="127.0.0.1", port=args.port, database="shopping_lab", user=user,
                             password=password, charset="utf8mb4", autocommit=False, binary_prefix=True) as db:
            print(import_catalog(db, extra=args.extra))
    except ImportError:
        sys.exit("请安装 PyMySQL 和 Pillow")
    except (OSError, BadZipFile, csv.Error, UnicodeError):
        sys.exit("文件缺失、无法读取或格式错误，请核对清单和图片包")
    except ValueError as error:
        sys.exit(str(error))
    except pymysql.MySQLError as error:
        code = error.args[0] if error.args and isinstance(error.args[0], int) else "未知"
        sys.exit(f"MySQL 操作失败，错误码 {code}。请核对迁移 14 和数据库基线。")


if __name__ == "__main__":
    main()
