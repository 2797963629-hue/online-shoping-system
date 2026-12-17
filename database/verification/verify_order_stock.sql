-- MySQL 8.4，只读。正常返回空集，每个异常订单商品一行，anomaly_count 为异常行总数。
-- 数量均为有符号库存变动。NULL 表示不应有流水或实际未记账。
-- LEGACY 组可能只有期初库存或旧 SALE 流水，仍由 verify_current_schema.sql 核对余额及既有回补。
USE shopping_lab;

WITH trades AS (
    SELECT o.order_id,o.shop_id,g.pay_status,f.refund_type
    FROM sales_order o JOIN checkout_group g ON g.group_id=o.group_id
    LEFT JOIN v_refund_settlement f ON f.order_id=o.order_id
    WHERE g.pay_status<>'LEGACY'
), line_keys AS (
    -- 两边取并集，避免只检查订单明细而漏掉不属于该订单的商品流水。
    SELECT order_id,product_id FROM order_item
    UNION
    SELECT order_id,product_id FROM stock_log WHERE order_id IS NOT NULL
), expected AS (
    SELECT t.order_id,t.shop_id,k.product_id,t.pay_status,t.refund_type,
           -i.quantity AS reserve_delta,
           IF(t.pay_status IN ('CANCELLED','EXPIRED'),i.quantity,NULL) AS release_delta,
           IF(t.refund_type IN ('DIRECT','DISPUTE_DIRECT','RETURN'),i.quantity,NULL) AS refund_delta
    FROM trades t JOIN line_keys k ON k.order_id=t.order_id
    LEFT JOIN order_item i ON i.order_id=k.order_id AND i.product_id=k.product_id
), comparisons AS (
    -- uq_stock_trade 保证每个订单、商品、类型最多一行。
    SELECT e.*,r.delta AS actual_reserve,c.delta AS actual_release,b.delta AS actual_refund,
           (COALESCE(r.shop_id<>e.shop_id,0) OR COALESCE(c.shop_id<>e.shop_id,0)
            OR COALESCE(b.shop_id<>e.shop_id,0)) AS wrong_shop,
           s.delta AS unexpected_sale
    FROM expected e
    LEFT JOIN stock_log r ON r.order_id=e.order_id AND r.product_id=e.product_id AND r.change_type='RESERVE'
    LEFT JOIN stock_log c ON c.order_id=e.order_id AND c.product_id=e.product_id AND c.change_type='RELEASE'
    LEFT JOIN stock_log b ON b.order_id=e.order_id AND b.product_id=e.product_id AND b.change_type='REFUND'
    LEFT JOIN stock_log s ON s.order_id=e.order_id AND s.product_id=e.product_id AND s.change_type='SALE'
)
SELECT comparisons.*,COUNT(*) OVER () AS anomaly_count
FROM comparisons
WHERE NOT (reserve_delta <=> actual_reserve)
   OR NOT (release_delta <=> actual_release)
   OR NOT (refund_delta <=> actual_refund)
   OR wrong_shop OR unexpected_sale IS NOT NULL
ORDER BY order_id,product_id;
