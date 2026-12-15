-- 04  在 02 的样例数据上实测约束和回滚；不留下商品、订单或明细变动。
USE shopping_lab;
SET NAMES utf8mb4;
DELIMITER $$
CREATE PROCEDURE IF NOT EXISTS lab_p3_check_constraints_v1()
SQL SECURITY INVOKER
BEGIN
    DECLARE stock_check, item_key, request_key, category_fk, delete_guard BOOLEAN DEFAULT FALSE;
    DECLARE before_qty, during_qty, after_qty INT;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    START TRANSACTION;
    IF NOT EXISTS (SELECT 1 FROM product WHERE product_id = 1001)
       OR NOT EXISTS (SELECT 1 FROM v_order_detail WHERE order_id = 5003 AND user_id = 1)
       OR NOT EXISTS (SELECT 1 FROM v_order_detail WHERE order_id = 5001 AND user_id = 1 AND product_id = 1001)
       OR EXISTS (SELECT 1 FROM category WHERE category_id = 4294967295) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Run this exercise on the supplied sample data.';
    END IF;

    BEGIN
        DECLARE CONTINUE HANDLER FOR 3819 SET stock_check = TRUE;
        UPDATE product SET stock_qty = -1 WHERE product_id = 1001;
    END;
    BEGIN
        DECLARE CONTINUE HANDLER FOR 1062 SET item_key = TRUE;
        INSERT INTO order_item (order_id, product_id, quantity, sale_price)
        VALUES (5001, 1003, 1, 12.50);
    END;
    BEGIN
        DECLARE CONTINUE HANDLER FOR 1062 SET request_key = TRUE;
        UPDATE sales_order AS dst JOIN sales_order AS src ON src.order_id = 5001
        SET dst.request_id = src.request_id WHERE dst.order_id = 5003;
    END;
    BEGIN
        DECLARE CONTINUE HANDLER FOR 1452 SET category_fk = TRUE;
        UPDATE product SET category_id = 4294967295 WHERE product_id = 1001;
    END;
    BEGIN
        DECLARE CONTINUE HANDLER FOR 1451 SET delete_guard = TRUE;
        DELETE FROM product WHERE product_id = 1001;
    END;
    ROLLBACK;

    START TRANSACTION;
    SELECT stock_qty INTO before_qty FROM product WHERE product_id = 1001 FOR UPDATE;
    UPDATE product SET stock_qty = stock_qty + 1 WHERE product_id = 1001;
    SELECT stock_qty INTO during_qty FROM product WHERE product_id = 1001;
    ROLLBACK;
    SELECT stock_qty INTO after_qty FROM product WHERE product_id = 1001;

    SELECT '01 negative stock' AS test_case, IF(stock_check, 'PASS', 'FAIL') AS result
    UNION ALL SELECT '02 one line per order', IF(item_key, 'PASS', 'FAIL')
    UNION ALL SELECT '03 duplicate request', IF(request_key, 'PASS', 'FAIL')
    UNION ALL SELECT '04 missing category', IF(category_fk, 'PASS', 'FAIL')
    UNION ALL SELECT '05 referenced product', IF(delete_guard, 'PASS', 'FAIL')
    UNION ALL SELECT '06 rollback stock', IF(during_qty = before_qty + 1 AND after_qty = before_qty, 'PASS', 'FAIL');
    SELECT before_qty AS stock_before, during_qty AS stock_in_transaction, after_qty AS stock_after_rollback;
END$$
DELIMITER ;

CALL lab_p3_check_constraints_v1();
DROP PROCEDURE IF EXISTS lab_p3_check_constraints_v1;
