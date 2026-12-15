-- MySQL 8.4。适用于已升级至 10 的 shopping_lab，整文件只读，不依赖固定样例行数。
USE shopping_lab;

-- 先看结构。预期分别为 18、2、3。若缺失，先确认数据源及已执行的迁移。
SELECT COUNT(CASE WHEN table_type='BASE TABLE' AND engine='InnoDB' AND table_name IN
           ('user_account','role','user_role','shop','shop_application','category','product',
            'user_address','cart_item','checkout_group','sales_order','order_item','stock_log',
            'order_refund','payment_record','shipment','order_status_log','admin_action_log') THEN 1 END) AS required_tables,
       COUNT(CASE WHEN table_type='VIEW' AND table_name IN ('v_active_product','v_order_detail')
           THEN 1 END) AS required_views,
       (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE()
         AND ((table_name='checkout_group' AND column_name IN ('pay_status','expires_at'))
           OR (table_name='sales_order' AND column_name='order_status'))) AS fulfillment_columns
FROM information_schema.tables WHERE table_schema=DATABASE();

-- 交易对账。各列均为异常记录数，正常结果全为 0。
WITH order_totals AS (
    SELECT o.order_id, o.group_id, COUNT(i.product_id) AS item_count,
           SUM(i.quantity * i.sale_price) AS amount
    FROM sales_order o LEFT JOIN order_item i ON i.order_id=o.order_id
    GROUP BY o.order_id, o.group_id
), group_totals AS (
    SELECT group_id, SUM(amount) AS amount FROM order_totals GROUP BY group_id
)
SELECT
    (SELECT COUNT(*) FROM product p LEFT JOIN
        (SELECT product_id, SUM(delta) AS qty FROM stock_log GROUP BY product_id) l
        ON p.product_id=l.product_id WHERE p.stock_qty<>COALESCE(l.qty,0)) AS stock_mismatches,
    (SELECT COUNT(*) FROM sales_order o JOIN order_item i ON i.order_id=o.order_id
        JOIN product p ON p.product_id=i.product_id WHERE o.shop_id<>p.shop_id) AS shop_mismatches,
    (SELECT COUNT(*) FROM checkout_group g LEFT JOIN group_totals t ON t.group_id=g.group_id
        WHERE t.group_id IS NULL) AS orphan_groups,
    (SELECT COUNT(*) FROM checkout_group g LEFT JOIN payment_record p ON p.group_id=g.group_id
        LEFT JOIN group_totals t ON t.group_id=g.group_id
        WHERE (g.pay_status='PAID')<>(p.group_id IS NOT NULL)
           OR (p.group_id IS NOT NULL AND NOT (p.paid_amount <=> t.amount))) AS invalid_payments,
    (SELECT COUNT(*) FROM sales_order o JOIN order_totals t ON t.order_id=o.order_id
        JOIN checkout_group g ON g.group_id=o.group_id
        WHERE t.item_count=0 OR g.user_id<>o.user_id OR g.request_id<>o.request_id
           OR (g.pay_status IN ('UNPAID','CANCELLED','EXPIRED') AND o.order_status<>g.pay_status)
           OR (g.pay_status='PAID' AND o.order_status NOT IN ('TO_SHIP','SHIPPED','COMPLETED','REFUNDED'))
           OR (g.pay_status='LEGACY' AND o.order_status NOT IN ('LEGACY','REFUNDED'))
           OR (o.order_status IN ('SHIPPED','COMPLETED'))<>
                EXISTS (SELECT 1 FROM shipment s WHERE s.order_id=o.order_id)
           OR NOT (o.order_status <=> (SELECT l.to_status FROM order_status_log l
               WHERE l.order_id=o.order_id ORDER BY l.event_id DESC LIMIT 1))) AS invalid_orders,
    (SELECT COUNT(*) FROM sales_order o JOIN order_totals t ON t.order_id=o.order_id
        LEFT JOIN order_refund r ON r.order_id=o.order_id
        WHERE (o.order_status='REFUNDED')<>COALESCE(r.status='APPROVED',0)
           OR (r.order_id IS NOT NULL AND NOT (r.refund_amount <=> t.amount))) AS invalid_refunds;

-- 只在刚完成整库初始化时比对 8、7、3、123.30、106。日常运行后按实际业务核对。
SELECT (SELECT COUNT(*) FROM product) AS products,
       (SELECT COUNT(*) FROM v_active_product) AS visible_products,
       (SELECT COUNT(*) FROM sales_order) AS orders_total,
       (SELECT SUM(order_amount) FROM v_order_detail) AS order_lines_amount,
       (SELECT SUM(stock_qty) FROM product) AS total_stock;
