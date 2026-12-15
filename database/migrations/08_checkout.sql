-- 第三轮 v1。仅用于已完成 07 的 shopping_lab。先停写、备份，再在 DataGrip 整文件执行。
-- DDL 隐式提交。异常时保持停写并核对备份，切勿反复加载种子数据。
USE shopping_lab;
SET NAMES utf8mb4;

SELECT COUNT(*) AS orders_before,
       (SELECT SUM(quantity*sale_price) FROM order_item) AS amount_before,
       (SELECT SUM(refund_amount) FROM order_refund) AS refunds_before
FROM sales_order;

CREATE TABLE IF NOT EXISTS cart_item (
    user_id INT UNSIGNED NOT NULL,
    product_id INT UNSIGNED NOT NULL,
    quantity INT NOT NULL,
    PRIMARY KEY (user_id, product_id),
    FOREIGN KEY (user_id) REFERENCES user_account(user_id),
    FOREIGN KEY (product_id) REFERENCES product(product_id),
    CHECK (quantity BETWEEN 1 AND 9999)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS user_address (
    address_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    recipient VARCHAR(50) NOT NULL,
    phone VARCHAR(24) NOT NULL,
    location VARCHAR(250) NOT NULL,
    revision INT UNSIGNED NOT NULL DEFAULT 1,
    KEY ix_address_user(user_id,address_id),
    FOREIGN KEY (user_id) REFERENCES user_account(user_id),
    CHECK (CHAR_LENGTH(TRIM(recipient))>0 AND CHAR_LENGTH(TRIM(phone))>0 AND CHAR_LENGTH(TRIM(location))>0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 地址号与版本用于重试比对，保留独立收货快照，允许顾客删除原地址。
CREATE TABLE IF NOT EXISTS checkout_group (
    group_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    request_id BINARY(16) NOT NULL,
    source ENUM('LEGACY','DIRECT','CART') NOT NULL,
    address_id BIGINT UNSIGNED,
    revision INT UNSIGNED,
    recipient VARCHAR(50),
    phone VARCHAR(24),
    location VARCHAR(250),
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE KEY uq_group_request(user_id,request_id),
    FOREIGN KEY (user_id) REFERENCES user_account(user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

DROP PROCEDURE IF EXISTS lab_upgrade_checkout_v1;
DELIMITER $$
CREATE PROCEDURE lab_upgrade_checkout_v1()
SQL SECURITY INVOKER
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='sales_order' AND column_name='group_id') THEN
        ALTER TABLE sales_order ADD group_id BIGINT UNSIGNED NULL, ADD shop_name VARCHAR(120) NULL;
    END IF;
    INSERT INTO checkout_group(user_id,request_id,source,created_at)
    SELECT o.user_id,o.request_id,'LEGACY',o.created_at FROM sales_order o
    LEFT JOIN checkout_group g ON g.user_id=o.user_id AND g.request_id=o.request_id
    WHERE o.group_id IS NULL AND g.group_id IS NULL;
    UPDATE sales_order o JOIN checkout_group g ON g.user_id=o.user_id AND g.request_id=o.request_id
        JOIN shop s ON s.shop_id=o.shop_id
        SET o.group_id=g.group_id,o.shop_name=s.shop_name WHERE o.group_id IS NULL;
    IF EXISTS (SELECT 1 FROM information_schema.statistics WHERE table_schema=DATABASE()
               AND table_name='sales_order' AND index_name='uq_order_request') THEN
        ALTER TABLE sales_order MODIFY group_id BIGINT UNSIGNED NOT NULL, MODIFY shop_name VARCHAR(120) NOT NULL,
            ADD CONSTRAINT fk_order_group FOREIGN KEY (group_id) REFERENCES checkout_group(group_id),
            ADD UNIQUE KEY uq_group_shop(group_id,shop_id), DROP INDEX uq_order_request;
    END IF;

    -- 先解除原来指向 order_item(order_id) 的外键，整店退款仍限一笔。
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='order_refund' AND column_name='refund_id') THEN
        ALTER TABLE order_refund DROP FOREIGN KEY fk_refund_order,
            DROP PRIMARY KEY, ADD refund_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY FIRST,
            ADD UNIQUE KEY uq_refund_order(order_id),
            ADD CONSTRAINT fk_refund_sale FOREIGN KEY (order_id) REFERENCES sales_order(order_id),
            MODIFY refund_amount DECIMAL(26,2) NOT NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='order_item' AND column_name='product_name') THEN
        ALTER TABLE order_item DROP PRIMARY KEY, ADD PRIMARY KEY(order_id,product_id),
            ADD product_name VARCHAR(120) NULL,
            ADD name_source ENUM('BACKFILL','PURCHASE') NOT NULL DEFAULT 'PURCHASE';
    END IF;
    UPDATE order_item i JOIN product p ON p.product_id=i.product_id
        SET i.product_name=p.product_name,i.name_source='BACKFILL' WHERE i.product_name IS NULL;
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
               AND table_name='order_item' AND column_name='product_name' AND is_nullable='YES') THEN
        ALTER TABLE order_item MODIFY product_name VARCHAR(120) NOT NULL;
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_checkout_v1();
DROP PROCEDURE lab_upgrade_checkout_v1;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_order_detail AS
SELECT o.order_id,o.user_id,o.created_at,i.product_id,i.product_name,
       i.quantity,i.sale_price,i.quantity*i.sale_price AS order_amount,o.shop_id,o.shop_name,
       o.group_id,i.name_source,g.source,g.recipient,g.phone,g.location
FROM sales_order o JOIN order_item i ON i.order_id=o.order_id
JOIN checkout_group g ON g.group_id=o.group_id;

SELECT '08_checkout_v1' AS migration, COUNT(*) AS orders_after,
       (SELECT SUM(quantity*sale_price) FROM order_item) AS amount_after,
       (SELECT SUM(refund_amount) FROM order_refund) AS refunds_after,
       (SELECT COUNT(*) FROM sales_order o LEFT JOIN checkout_group g ON o.group_id=g.group_id
          WHERE g.group_id IS NULL OR g.user_id<>o.user_id OR g.request_id<>o.request_id
             OR NOT EXISTS (SELECT 1 FROM order_item i WHERE i.order_id=o.order_id)) AS invalid_orders,
       (SELECT COUNT(*) FROM checkout_group g WHERE NOT EXISTS
          (SELECT 1 FROM sales_order o WHERE o.group_id=g.group_id)) AS orphan_groups,
       (SELECT COUNT(*) FROM product p WHERE p.stock_qty<>COALESCE(
          (SELECT SUM(l.delta) FROM stock_log l WHERE l.product_id=p.product_id),0)) AS stock_mismatches
FROM sales_order;
