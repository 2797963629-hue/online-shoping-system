-- 02  导入已成交的业务快照。仅当五张业务表全部为空时导入。
-- 同一 MySQL 会话内整文件运行。失败整批回滚；已有业务数据时整体跳过。
USE shopping_lab;
SET NAMES utf8mb4;
SET SESSION time_zone = '+08:00';

DELIMITER $$
CREATE PROCEDURE IF NOT EXISTS lab_p3_load_fixture_v1()
SQL SECURITY INVOKER
load_fixture: BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    IF EXISTS (SELECT 1 FROM user_account) OR EXISTS (SELECT 1 FROM category)
        OR EXISTS (SELECT 1 FROM product) OR EXISTS (SELECT 1 FROM sales_order)
        OR EXISTS (SELECT 1 FROM order_item) THEN
        ROLLBACK;
        SELECT 'SKIPPED_NONEMPTY' AS load_status;
        LEAVE load_fixture;
    END IF;

    -- 三个实验应用账户，盐值各自独立；测试口令见实施文档。
    INSERT INTO user_account (user_id, login_name, password_hash, role_code) VALUES
      (1, 'buyer_lin', 'pbkdf2_sha256$600000$ZTuHazijfaVu3Dv+bf8Kcw==$i3U52HHs+EvOTnQuzg+bxw1rq2bJ1Jd8QetDsnKrCXs=', 'customer'),
      (2, 'buyer_zhou', 'pbkdf2_sha256$600000$ZkNhsgofFXKEHXTQpL35tQ==$8PTJdu7TjWamK+VTGFVJkztirhtVhoZaJddCksZ7rAs=', 'customer'),
      (3, 'shop_admin', 'pbkdf2_sha256$600000$psvavk3fyT6eN2UEUoodBg==$oytVj9t+pTLYnXIrAP7XVIB1meFFXmRKH4C0+Ps9PpE=', 'admin');

    INSERT INTO category (category_id, category_name) VALUES
      (10, '日用百货'), (20, '文具用品'), (30, '数码配件');

    -- 库存为三笔历史交易完成后的余量，不再为这些订单重复扣减。
    INSERT INTO product
      (product_id, category_id, product_name, unit_price, stock_qty, is_active) VALUES
      (1001, 10, '晴雨折叠伞', 49.90,  3, 1),
      (1002, 10, '陶瓷马克杯', 29.90,  0, 1),
      (1003, 20, '原木笔记本', 12.50,  1, 1),
      (1004, 20, '黑色中性笔',  3.50, 60, 1),
      (1005, 20, '桌面收纳盒', 19.80, 12, 1),
      (1006, 10, '棉布手提袋', 18.50,  6, 0),
      (1007, 30, 'USB 阅读灯', 35.00,  9, 1),
      (1008, 30, '编织充电线', 16.90, 15, 1);

    INSERT INTO sales_order (order_id, user_id, request_id, created_at) VALUES
      (5001, 1, UUID_TO_BIN('ab000001-0000-4000-8000-000000005001'), '2026-12-01 09:00:00'),
      (5002, 2, UUID_TO_BIN('ab000002-0000-4000-8000-000000005002'), '2026-12-02 14:30:00'),
      (5003, 1, UUID_TO_BIN('ab000003-0000-4000-8000-000000005003'), '2026-12-03 16:05:00');

    INSERT INTO order_item (order_id, product_id, quantity, sale_price) VALUES
      (5001, 1001, 2, 39.90),
      (5002, 1006, 1, 18.50),
      (5003, 1003, 2, 12.50);

    COMMIT;
    SELECT 'LOADED' AS load_status;
END$$
DELIMITER ;

CALL lab_p3_load_fixture_v1();
DROP PROCEDURE IF EXISTS lab_p3_load_fixture_v1;
