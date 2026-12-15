-- 第二轮。停服备份后，在已完成 06 的实验库中整文件执行。DDL 会隐式提交。
USE shopping_lab;
SET NAMES utf8mb4;

DROP PROCEDURE IF EXISTS lab_upgrade_inventory_v1;
DELIMITER $$
CREATE PROCEDURE lab_upgrade_inventory_v1()
SQL SECURITY INVOKER
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema=DATABASE() AND table_name='product' AND column_name='edit_version') THEN
        ALTER TABLE product ADD edit_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
                            ADD image_data MEDIUMBLOB NULL;
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_inventory_v1();
DROP PROCEDURE lab_upgrade_inventory_v1;

CREATE TABLE IF NOT EXISTS stock_log (
    log_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    shop_id INT UNSIGNED NOT NULL,
    product_id INT UNSIGNED NOT NULL,
    actor_id INT UNSIGNED,
    change_type ENUM('OPENING','MANUAL','SALE','REFUND') NOT NULL,
    before_qty INT NOT NULL,
    delta INT NOT NULL,
    after_qty INT NOT NULL,
    reason VARCHAR(200) NOT NULL,
    order_id BIGINT UNSIGNED,
    request_id BINARY(16),
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (shop_id) REFERENCES shop(shop_id),
    FOREIGN KEY (product_id) REFERENCES product(product_id),
    FOREIGN KEY (actor_id) REFERENCES user_account(user_id),
    FOREIGN KEY (order_id) REFERENCES sales_order(order_id),
    UNIQUE KEY uq_stock_request (shop_id, request_id),
    UNIQUE KEY uq_stock_trade (order_id, product_id, change_type),
    KEY ix_stock_shop (shop_id, log_id),
    KEY ix_stock_product (product_id, log_id),
    CHECK (before_qty >= 0 AND after_qty >= 0 AND before_qty + delta = after_qty),
    CHECK ((change_type='OPENING' AND actor_id IS NULL AND before_qty=0 AND request_id IS NULL AND order_id IS NULL)
        OR (change_type='MANUAL' AND actor_id IS NOT NULL AND delta<>0 AND request_id IS NOT NULL AND order_id IS NULL)
        OR (change_type IN ('SALE','REFUND') AND actor_id IS NOT NULL AND request_id IS NULL AND order_id IS NOT NULL
            AND IF(change_type='SALE',delta<0,delta>0)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 只登记升级时的余额，不从历史订单推测之前的补货记录。
INSERT INTO stock_log(shop_id,product_id,change_type,before_qty,delta,after_qty,reason)
SELECT p.shop_id,p.product_id,'OPENING',0,p.stock_qty,p.stock_qty,'升级时库存余额'
FROM product p WHERE NOT EXISTS (SELECT 1 FROM stock_log l WHERE l.product_id=p.product_id);

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_active_product AS
SELECT p.product_id,p.product_name,p.category_id,c.category_name,p.unit_price,p.stock_qty,s.shop_id,s.shop_name,
       p.edit_version,p.image_data IS NOT NULL AS has_image
FROM product p JOIN category c ON c.category_id=p.category_id JOIN shop s ON s.shop_id=p.shop_id
WHERE p.is_active=1 AND p.blocked=0 AND s.enabled=1;

SELECT COUNT(*) AS products,
       COALESCE(SUM(stock_qty <> COALESCE((SELECT SUM(delta) FROM stock_log l WHERE l.product_id=p.product_id),0)),0)
           AS stock_mismatches
FROM product p;
