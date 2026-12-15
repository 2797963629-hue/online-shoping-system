-- 03  只读核验。固定预期对应 02 刚导入的原始数据。
USE shopping_lab;
SET NAMES utf8mb4;
SELECT DATABASE() AS schema_name, VERSION() AS mysql_version;

-- A. 对象、引擎、索引键序及约束定义
SELECT table_name, table_type, engine, table_collation
FROM information_schema.tables
WHERE table_schema = DATABASE()
ORDER BY table_type, table_name;

SELECT table_name, index_name, MIN(non_unique) AS non_unique,
       GROUP_CONCAT(CONCAT(column_name, IF(collation = 'D', ' DESC', ''))
                    ORDER BY seq_in_index SEPARATOR ', ') AS index_columns
FROM information_schema.statistics
WHERE table_schema = DATABASE()
GROUP BY table_name, index_name
ORDER BY table_name, index_name;

SELECT table_name, constraint_name, referenced_table_name, update_rule, delete_rule
FROM information_schema.referential_constraints
WHERE constraint_schema = DATABASE()
ORDER BY table_name, constraint_name;

SELECT constraint_name, check_clause
FROM information_schema.check_constraints
WHERE constraint_schema = DATABASE()
ORDER BY constraint_name;

-- B. 初始数据验收。每行都应为 PASS；有差异时同时显示实际值和期望值。
WITH checks AS (
    SELECT '01 accounts' AS item, COUNT(*) AS actual, 3 AS expected FROM user_account
    UNION ALL SELECT '02 categories', COUNT(*), 3 FROM category
    UNION ALL SELECT '03 products', COUNT(*), 8 FROM product
    UNION ALL SELECT '04 orders', COUNT(*), 3 FROM sales_order
    UNION ALL SELECT '05 detail rows', COUNT(*), 3 FROM order_item
    UNION ALL SELECT '06 active products', COUNT(*), 7 FROM v_active_product
    UNION ALL SELECT '07 total stock', COALESCE(SUM(stock_qty), 0), 106 FROM product
    UNION ALL SELECT '08 order total', COALESCE(SUM(order_amount), 0), 123.30 FROM v_order_detail
    UNION ALL SELECT '09 zero stock visible', COUNT(*), 1 FROM v_active_product WHERE product_id = 1002 AND stock_qty = 0
    UNION ALL SELECT '10 inactive hidden', COUNT(*), 0 FROM v_active_product WHERE product_id = 1006
    UNION ALL SELECT '11 inactive history', COUNT(*), 1 FROM v_order_detail WHERE order_id = 5002 AND product_id = 1006 AND order_amount = 18.50
    UNION ALL SELECT '12 historical price', COUNT(*), 1 FROM v_order_detail AS d JOIN product AS p USING (product_id)
      WHERE d.order_id = 5001 AND p.unit_price = 49.90 AND d.sale_price = 39.90 AND d.order_amount = 79.80
    UNION ALL SELECT '13 missing detail', COUNT(*), 0 FROM sales_order AS o LEFT JOIN order_item AS i USING (order_id) WHERE i.order_id IS NULL
    UNION ALL SELECT '14 last unit', COUNT(*), 1 FROM v_active_product WHERE product_id = 1003 AND stock_qty = 1
)
SELECT item, actual, expected, IF(actual = expected, 'PASS', 'FAIL') AS result
FROM checks ORDER BY item;

-- C. 顾客侧可见结果。依次得到 1003；5003、5001；空集。
SELECT * FROM v_active_product
WHERE category_id = 20 AND product_name LIKE '%笔记%' ORDER BY product_id;
SELECT order_id, product_name, quantity, sale_price, order_amount
FROM v_order_detail WHERE user_id = 1 ORDER BY created_at DESC, order_id DESC;
SELECT order_id FROM v_order_detail WHERE user_id = 2 AND order_id = 5001;

-- D. 查看执行计划；小样本时优化器可能选全表扫描。
EXPLAIN SELECT product_id FROM product WHERE category_id = 20 AND is_active = 1;
EXPLAIN SELECT order_id, created_at FROM sales_order
WHERE user_id = 1 ORDER BY created_at DESC, order_id DESC;
