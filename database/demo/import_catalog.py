"""给已完成迁移 12 的本机实验库追加五家演示店铺及带图商品。"""
import argparse
import csv
import os
from base64 import b64encode
from getpass import getpass
from hashlib import pbkdf2_hmac
from pathlib import Path
from zipfile import ZipFile

import pymysql


HERE = Path(__file__).resolve().parent
OPENING_REASON = "演示商品期初库存"


def rows(name):
    with (HERE / name).open(encoding="utf-8-sig", newline="") as file:
        return list(csv.DictReader(file))


def password_hash():
    # 与 AccountService 的教学账号格式一致，每个店主使用独立的盐。
    salt = os.urandom(16)
    key = pbkdf2_hmac("sha256", b"ShopLab2026!", salt, 600000)
    return f"pbkdf2_sha256$600000${b64encode(salt).decode()}${b64encode(key).decode()}"


def already_loaded(cur, shops):
    # 只核对店主和不可编辑的期初流水。改名、调价、上下架及交易都不应使商品重新导入。
    cur.execute("""
        SELECT u.login_name, s.shop_name,
               (SELECT COUNT(DISTINCT product_id) FROM stock_log
                WHERE shop_id=s.shop_id AND change_type='OPENING' AND reason=%s)
        FROM user_account u LEFT JOIN shop s ON s.owner_id=u.user_id
        WHERE u.login_name IN %s OR s.shop_name IN %s
    """, (OPENING_REASON, [s["login_name"] for s in shops], [s["shop_name"] for s in shops]))
    existing = set(cur.fetchall())
    if not existing:
        return False
    if existing != {(s["login_name"], s["shop_name"], 20) for s in shops}:
        raise ValueError("演示账号或店名已被占用，或历史导入不完整，已停止。")
    return True


def add_shop(cur, shop):
    cur.execute("INSERT INTO user_account(login_name, password_hash, role_code) VALUES (%s,%s,'customer')",
                (shop["login_name"], password_hash()))
    owner = cur.lastrowid
    cur.execute("INSERT INTO user_role(user_id, role_code) VALUES (%s,'customer'),(%s,'merchant')",
                (owner, owner))
    cur.execute("INSERT INTO shop(owner_id, shop_name, introduction) VALUES (%s,%s,%s)",
                (owner, shop["shop_name"], shop["introduction"]))
    shop_id = cur.lastrowid
    cur.execute("INSERT INTO shop_return_address(shop_id, recipient, phone, location) VALUES (%s,%s,%s,%s)",
                (shop_id, shop["recipient"], shop["phone"], shop["location"]))
    return shop_id


def category_id(cur, name):
    cur.execute("SELECT category_id FROM category WHERE category_name=%s", (name,))
    found = cur.fetchone()
    if found:
        return found[0]
    cur.execute("INSERT INTO category(category_name) VALUES (%s)", (name,))
    return cur.lastrowid


def import_catalog(db):
    shops = rows("shops.csv")
    products = rows("products.csv")
    groups = {s["login_name"]: [] for s in shops}
    for item in products:
        groups[item["login_name"]].append(item)
    if (len(shops) != 5 or len(groups) != 5 or any(len(g) != 20 for g in groups.values())
            or len({p["dummyjson_id"] for p in products}) != 100):
        raise ValueError("商品清单应包含 5 家店铺，每家 20 件，来源编号不可重复。")

    with db.cursor() as cur, ZipFile(HERE / "images.zip") as images:
        if already_loaded(cur, shops):
            return "SKIPPED_ALREADY_LOADED"
        stores = {s["login_name"]: add_shop(cur, s) for s in shops}
        categories = {name: category_id(cur, name) for name in sorted({p["category_name"] for p in products})}
        # 商城默认按商品编号排列，轮流从各店取一件。
        for batch in zip(*groups.values()):
            for p in batch:
                shop_id = stores[p["login_name"]]
                qty = int(p["stock_qty"])
                photo = images.read(p["dummyjson_id"] + ".jpg")
                if not photo.startswith(b"\xff\xd8") or not photo.endswith(b"\xff\xd9") or len(photo) > 2*1024*1024:
                    raise ValueError(f"图片格式或大小异常：{p['product_name']}")
                cur.execute("""
                    INSERT INTO product(shop_id, category_id, product_name, unit_price, stock_qty,
                                        is_active, image_data)
                    VALUES (%s,%s,%s,%s,%s,1,%s)
                """, (shop_id, categories[p["category_name"]], p["product_name"], p["unit_price"], qty, photo))
                cur.execute("""
                    INSERT INTO stock_log(shop_id, product_id, change_type, before_qty, delta, after_qty, reason)
                    VALUES (%s,%s,'OPENING',0,%s,%s,%s)
                """, (shop_id, cur.lastrowid, qty, qty, OPENING_REASON))

        cur.execute("SELECT COUNT(*) FROM v_active_product WHERE shop_id IN %s AND has_image=1 AND stock_qty>0",
                    (list(stores.values()),))
        if cur.fetchone()[0] != 100 or not already_loaded(cur, shops):
            raise ValueError("新增商品或期初库存核验失败。")
    db.commit()
    return "IMPORTED 5 shops, 100 products"


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", default="shopping_lab")
    parser.add_argument("--port", type=int, default=3306)
    args = parser.parse_args()
    user = os.getenv("SHOP_DB_USER") or input("MySQL 用户名：")
    password = os.getenv("SHOP_DB_PASSWORD")
    if password is None:
        password = getpass("MySQL 密码：")
    # 只在校验成功后提交，异常时关闭连接会整体回滚。
    with pymysql.connect(host="127.0.0.1", port=args.port, database=args.database, user=user,
                         password=password, charset="utf8mb4", autocommit=False, binary_prefix=True) as connection:
        print(import_catalog(connection))
