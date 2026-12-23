"""GG-054 离线回归。SQL 在内存 SQLite 上实际执行，不访问本机 MySQL。"""
import csv
import io
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "database" / "demo"))
try:
    from PIL import Image
except ImportError:
    Image = None

SHOPS = "login_name,shop_name,introduction,recipient,phone,location"
PRODUCTS = "source_id,image_id,login_name,category_name,product_name,unit_price,stock_qty,description,specifications"
LEGACY = "shop_name,product_name,image_id,description,specifications"


class Cursor(sqlite3.Cursor):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    def execute(self, sql, params=()):
        return super().execute(sql.replace("%s", "?").replace("FOR UPDATE", ""), params)


class Database(sqlite3.Connection):
    def cursor(self):
        return super().cursor(factory=Cursor)

    def begin(self):
        self.execute("BEGIN")


def database(count):
    db = sqlite3.connect(":memory:", factory=Database)
    db.executescript("""
        CREATE TABLE user_account(user_id INTEGER PRIMARY KEY, login_name TEXT UNIQUE, password_hash TEXT, role_code TEXT);
        CREATE TABLE user_role(user_id INTEGER, role_code TEXT, PRIMARY KEY(user_id,role_code));
        CREATE TABLE shop(shop_id INTEGER PRIMARY KEY, owner_id INTEGER UNIQUE, shop_name TEXT UNIQUE,
                          introduction TEXT, enabled INTEGER DEFAULT 1);
        CREATE TABLE shop_return_address(shop_id INTEGER PRIMARY KEY, recipient TEXT, phone TEXT, location TEXT);
        CREATE TABLE category(category_id INTEGER PRIMARY KEY, category_name TEXT UNIQUE);
        CREATE TABLE product(product_id INTEGER PRIMARY KEY, shop_id INTEGER, category_id INTEGER, product_name TEXT,
            unit_price TEXT, stock_qty INTEGER, is_active INTEGER, blocked INTEGER DEFAULT 0, image_data BLOB,
            description TEXT, specifications TEXT, edit_version INTEGER DEFAULT 0);
        CREATE TABLE stock_log(log_id INTEGER PRIMARY KEY, shop_id INTEGER, product_id INTEGER, change_type TEXT,
            before_qty INTEGER, delta INTEGER, after_qty INTEGER, reason TEXT);
        CREATE TABLE sales_order(order_id INTEGER PRIMARY KEY, amount TEXT);
        CREATE VIEW v_active_product AS SELECT p.*, p.image_data IS NOT NULL AS has_image FROM product p
            JOIN shop s ON p.shop_id=s.shop_id WHERE p.is_active=1 AND p.blocked=0 AND s.enabled=1;
    """)
    for i in range(1, 7 + int(count > 108)):
        db.execute("INSERT INTO user_account VALUES (?,?,?,?)", (i, "owner%d" % i, "hash", "customer"))
        db.execute("INSERT INTO shop VALUES (?,?,?,'原店',1)", (i, i, "老店%d" % i))
    for i in range(8):
        db.execute("INSERT INTO category(category_name) VALUES (?)", ("旧分类%d" % i,))
    for i in range(count):
        db.execute("""INSERT INTO product(product_id,shop_id,category_id,product_name,unit_price,stock_qty,
                    is_active,image_data,description,specifications,edit_version) VALUES (?,?,1,?,'2.50',?,0,?,?,?,5)""",
                   (1001+i, owner(i), "原商品%d" % i, i, None if i < 8 or i >= 108 else photo(2000+i),
                    "手改介绍" if i in (0, 9) else "  ", "原规格" if i == 9 else None))
    db.executemany("INSERT INTO sales_order VALUES (?, '9.90')", [(i,) for i in range(24 if count > 108 else 3)])
    db.commit()
    return db


def owner(i):
    return 7 if i >= 108 else i % 6 + 1


def photo(i):
    if Image is None:
        # 没有 Pillow 时仅替代解码步骤，仍覆盖文件、大小、重复、事务和全部 SQL 逻辑。
        return b"\xff\xd8" + str(i).encode() + b"\xff\xd9"
    data = io.BytesIO()
    Image.new("RGB", (2, 2), ((i % 64)*4, (i // 64)*4, 32)).save(data, "JPEG", quality=100)
    return data.getvalue()


def write_csv(path, header, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(header.split(","))
        writer.writerows(rows)


class ExpandTest(unittest.TestCase):
    def setUp(self):
        # 旧脚本在模块顶层导入驱动。测试只复用其建店 SQL，无需网络驱动或真实口令。
        driver = patch.dict(sys.modules, {"pymysql": object()})
        driver.start()
        self.addCleanup(driver.stop)
        import import_catalog
        import expand_catalog
        self.expand = expand_catalog
        fast = patch.object(import_catalog, "password_hash", return_value="fixture")
        fast.start()
        self.addCleanup(fast.stop)
        if Image is None:
            decoder = patch.object(self.expand, "decode_jpeg", return_value=None)
            decoder.start()
            self.addCleanup(decoder.stop)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)
        self.shops = [["demo_%d" % i, "新店%d" % i, "店铺介绍", "售后", "010-0000-0000", "示例地址"] for i in range(33)]
        self.products = [["src%d" % i, "a+-_%d" % i, "demo_%d" % (i % 33),
                          "新分类%d" % (i % 10) if i % 11 else "旧分类0",
                          "新品%d" % i, "19.90", str(10+i), "新品介绍", "规格"] for i in range(892)]
        self.legacy = [["老店%d" % owner(i), "原商品%d" % i, "legacy-%d" % (1001+i) if i < 8 else "",
                        "原介绍%d" % i, "原规格%d" % i] for i in range(108)]
        self.files = {p[1] + ".jpg": photo(i) for i, p in enumerate(self.products)}
        self.files.update({p[2] + ".jpg": photo(1000+i) for i, p in enumerate(self.legacy[:8])})
        self.extra = None
        self.use_db(108)

    def use_db(self, count):
        self.db = database(count)
        self.addCleanup(self.db.close)
        if count > 108:
            self.extra = self.path / "local" / "extra.csv"
            self.extra.parent.mkdir(exist_ok=True)
            rows = [["老店7", "原商品%d" % i, "extra-%d" % i, "补充介绍", "规格"] for i in range(108, count)]
            write_csv(self.extra, LEGACY, rows)
            for i in range(108, count):
                (self.extra.parent / ("extra-%d.jpg" % i)).write_bytes(photo(1000+i))

    def run_import(self):
        write_csv(self.path / "shops.csv", SHOPS, self.shops)
        write_csv(self.path / "products.csv", PRODUCTS, self.products)
        write_csv(self.path / "legacy.csv", LEGACY, self.legacy)
        with ZipFile(self.path / "images.zip", "w") as images:
            for name, data in self.files.items():
                images.writestr(name, data)
        return self.expand.import_catalog(self.db, self.path, self.extra)

    def rows(self, sql):
        return self.db.execute(sql).fetchall()

    def snapshot(self):
        return list(self.db.iterdump())

    def rejected(self):
        self.db.commit()
        before = self.snapshot()
        with self.assertRaises(ValueError):
            self.run_import()
        self.assertFalse(self.db.in_transaction)
        self.assertEqual(before, self.snapshot())

    def test_both_baselines_preserve_history_and_only_patch_blank_fields(self):
        for n in (108, 111):
            with self.subTest(n=n):
                if n == 111:
                    self.use_db(n)
                history = self.rows("SELECT * FROM sales_order")
                old = self.rows("SELECT product_id,shop_id,unit_price,stock_qty,is_active FROM product")
                self.assertRegex(str(self.run_import()), "^IMPORTED")
                self.assertEqual(history, self.rows("SELECT * FROM sales_order"))
                self.assertEqual(old, self.rows("SELECT product_id,shop_id,unit_price,stock_qty,is_active FROM product "
                                                "WHERE product_id<=%d" % (1000+n)))
                self.assertEqual([(1000, 1000, 1000, 1000)], self.rows(
                    "SELECT count(*),count(image_data),count(NULLIF(trim(description),'')),"
                    "count(NULLIF(trim(specifications),'')) FROM product"))
                self.assertEqual([("手改介绍", "原规格0", 6, photo(1000)), ("手改介绍", "原规格", 5, photo(2009))],
                                 self.rows("SELECT description,specifications,edit_version,image_data FROM product "
                                           "WHERE product_id IN (1001,1010) ORDER BY product_id"))
                self.assertEqual([(39 if n == 108 else 40, 18, 66, 33)], self.rows(
                    "SELECT (SELECT count(*) FROM shop),(SELECT count(*) FROM category),"
                    "(SELECT count(*) FROM user_role),(SELECT count(*) FROM shop_return_address)"))
                self.assertEqual([(1000-n, 33, 1000-n)], self.rows(
                    "SELECT count(*),count(distinct l.shop_id),count(distinct l.product_id) FROM stock_log l "
                    "JOIN v_active_product p USING(shop_id,product_id) WHERE l.change_type='OPENING' "
                    "AND l.before_qty=0 AND l.after_qty=l.delta AND p.stock_qty=l.delta AND p.stock_qty>0"))
                self.assertEqual([("新品%d" % (999-n),)], self.rows("SELECT product_name FROM product ORDER BY product_id DESC LIMIT 1"))
                if n == 111:
                    self.assertEqual([(photo(1110),)], self.rows("SELECT image_data FROM product WHERE product_id=1111"))

    def test_idempotent_after_sale_rename_and_legacy_edit(self):
        self.use_db(111)
        self.run_import()
        self.extra = None  # 已完成的批次不再依赖本机覆盖文件
        self.db.execute("UPDATE product SET stock_qty=0,unit_price='0.99',product_name='改名',is_active=0 WHERE product_id=1112")
        self.db.execute("UPDATE product SET description=NULL, edit_version=17 WHERE product_id=1001")
        self.db.execute("UPDATE shop SET shop_name='店铺改名',enabled=0 WHERE shop_id=8")
        self.db.commit()
        before = self.snapshot()
        self.assertEqual("SKIPPED_ALREADY_LOADED", self.run_import())
        self.assertEqual(before, self.snapshot())
        self.assertFalse(self.db.in_transaction)

    def test_partial_batch_is_not_a_successful_rerun(self):
        self.run_import()
        self.db.execute("DELETE FROM stock_log WHERE log_id>=890")
        self.rejected()

    def test_late_failure_rolls_back_and_can_retry(self):
        self.db.execute("""CREATE TRIGGER trip BEFORE INSERT ON stock_log WHEN NEW.after_qty=898
                         BEGIN SELECT RAISE(ABORT, 'late failure'); END""")
        self.db.commit()
        before = self.snapshot()
        with self.assertRaisesRegex(sqlite3.IntegrityError, "late failure"):
            self.run_import()
        self.assertFalse(self.db.in_transaction)
        self.assertEqual(before, self.snapshot())
        self.db.execute("DROP TRIGGER trip")
        self.assertTrue(self.run_import().startswith("IMPORTED"))

    def test_final_audit_rolls_back_missing_address_or_role(self):
        for table in ("shop_return_address", "user_role"):
            with self.subTest(table=table):
                self.use_db(108)
                self.db.execute("CREATE TRIGGER omit BEFORE INSERT ON " + table + " BEGIN SELECT RAISE(IGNORE); END")
                self.rejected()

    def test_private_photo_must_come_from_overlay_directory(self):
        self.use_db(111)
        (self.extra.parent / "extra-110.jpg").unlink()
        self.files["extra-110.jpg"] = photo(1800)
        self.rejected()

    def test_uploaded_photo_is_never_replaced_by_legacy_suggestion(self):
        data = photo(1678)
        self.db.execute("UPDATE product SET image_data=?,specifications='自填' WHERE product_id=1001", (data,))
        self.db.commit()
        self.run_import()
        self.assertEqual([(data, "自填", 5)], self.rows(
            "SELECT image_data,specifications,edit_version FROM product WHERE product_id=1001"))

    def test_unexpected_seventh_shop_on_fresh_baseline_must_stop(self):
        self.db.execute("INSERT INTO user_account(user_id,login_name) VALUES(7,'another_owner')")
        self.db.execute("INSERT INTO shop(shop_id,owner_id,shop_name) VALUES(7,7,'意外店铺')")
        self.rejected()

    def test_rejects_wrong_or_ambiguous_baseline_and_missing_overlay(self):
        for sql in ["UPDATE product SET product_name='改名' WHERE product_id=1001",
                    "UPDATE product SET product_name='原商品0',shop_id=1 WHERE product_id=1002",
                    "DELETE FROM product WHERE product_id=1001",
                    "INSERT INTO user_account(login_name) VALUES('demo_0')",
                    "UPDATE shop SET shop_name='新店2' WHERE shop_id=1"]:
            with self.subTest(sql=sql):
                self.use_db(108)
                self.db.execute(sql)
                self.rejected()
        self.use_db(111)
        self.extra = None
        self.rejected()

    def test_invalid_products_and_conflicting_names(self):
        for col, value in [(0, "src1"), (1, "a+-_1"), (1, "../x"), (2, "unknown"), (4, "新品1"),
                           (4, "原商品8"), (5, "-1"), (5, "0.001"), (6, "0"), (7, " "),
                           (7, "长"*2001), (8, "长"*501)]:
            with self.subTest(col=col, value=value[:16]):
                old = self.products[0][col]
                self.products[0][col] = value
                self.rejected()
                self.products[0][col] = old

    def test_missing_duplicate_or_invalid_photos(self):
        first = self.files.pop("a+-_0.jpg")
        self.rejected()
        for bad in [self.files["a+-_1.jpg"], b"malformed", first[:-2], first + b"X" * (2*1024*1024)]:
            self.files["a+-_0.jpg"] = bad
            self.rejected()

    @unittest.skipIf(Image is None, "JPEG 解码用例需要 Pillow")
    def test_rejects_invalid_jpeg_even_with_markers(self):
        self.files["a+-_0.jpg"] = b"\xff\xd8broken\xff\xd9"
        self.rejected()


if __name__ == "__main__":
    unittest.main()
