-- MySQL 8.4。适用于已升级至 14 的 shopping_lab，整文件只读，不依赖固定样例行数。
USE shopping_lab;

-- 先看结构。预期分别为 23、3、3。若缺失，先确认数据源及已执行的迁移。
SELECT COUNT(CASE WHEN table_type='BASE TABLE' AND engine='InnoDB' AND table_name IN
           ('user_account','role','user_role','shop','shop_application','category','product',
            'user_address','cart_item','checkout_group','sales_order','order_item','stock_log',
            'order_refund','payment_record','shipment','order_status_log','admin_action_log',
            'order_return','after_sale_dispute','shop_return_address',
            'support_conversation','support_message') THEN 1 END) AS required_tables,
       COUNT(CASE WHEN table_type='VIEW' AND table_name IN ('v_active_product','v_order_detail','v_refund_settlement')
           THEN 1 END) AS required_views,
       (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE()
         AND ((table_name='checkout_group' AND column_name IN ('pay_status','expires_at'))
           OR (table_name='sales_order' AND column_name='order_status'))) AS fulfillment_columns
FROM information_schema.tables WHERE table_schema=DATABASE();

-- 14 号迁移。预期为 2，兼容没有填写详情的旧商品。
SELECT COUNT(*) AS product_detail_columns
FROM information_schema.columns
WHERE table_schema=DATABASE() AND table_name='product'
  AND data_type='varchar' AND is_nullable='YES' AND character_set_name='utf8mb4'
  AND ((column_name='description' AND character_maximum_length=2000)
    OR (column_name='specifications' AND character_maximum_length=500));

-- 交易对账。各列均为异常记录数，正常结果全为 0。
WITH order_totals AS (
    SELECT o.order_id, o.group_id, COUNT(i.product_id) AS item_count,
           SUM(i.quantity * i.sale_price) AS amount
    FROM sales_order o LEFT JOIN order_item i ON i.order_id=o.order_id
    GROUP BY o.order_id, o.group_id
), group_totals AS (
    SELECT group_id, SUM(amount) AS amount FROM order_totals GROUP BY group_id
), settlement AS (
    SELECT order_id, COUNT(*) AS settlements, SUM(refund_amount) AS amount, MAX(refund_type) AS refund_type
    FROM v_refund_settlement GROUP BY order_id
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
        LEFT JOIN settlement f ON f.order_id=o.order_id
        WHERE t.item_count=0 OR g.user_id<>o.user_id OR g.request_id<>o.request_id
           OR (g.pay_status IN ('UNPAID','CANCELLED','EXPIRED') AND o.order_status<>g.pay_status)
           OR (g.pay_status='PAID' AND o.order_status NOT IN ('TO_SHIP','SHIPPED','COMPLETED','REFUNDED'))
           OR (g.pay_status='LEGACY' AND o.order_status NOT IN ('LEGACY','REFUNDED'))
           OR (o.order_status IN ('SHIPPED','COMPLETED') OR COALESCE(f.refund_type IN ('RETURN','DISPUTE_INSPECTION','TIMEOUT'),0))<>
                EXISTS (SELECT 1 FROM shipment s WHERE s.order_id=o.order_id)
           OR NOT (o.order_status <=> (SELECT l.to_status FROM order_status_log l
               WHERE l.order_id=o.order_id ORDER BY l.event_id DESC LIMIT 1))) AS invalid_orders,
    (SELECT COUNT(*) FROM sales_order o JOIN order_totals t ON t.order_id=o.order_id
        LEFT JOIN order_refund r ON r.active_order=o.order_id
        LEFT JOIN settlement f ON f.order_id=o.order_id
        WHERE (o.order_status='REFUNDED')<>COALESCE(f.settlements,0)
           OR (f.order_id IS NOT NULL AND NOT (f.amount <=> t.amount))
           OR (r.order_id IS NOT NULL AND NOT (r.refund_amount <=> t.amount))) AS invalid_refunds,
    (SELECT COUNT(*) FROM order_return a JOIN order_totals t ON t.order_id=a.order_id
        JOIN sales_order o ON o.order_id=a.order_id
        WHERE NOT (a.refund_amount <=> t.amount) OR o.order_status NOT IN ('SHIPPED','COMPLETED','REFUNDED')
           OR (a.status IN ('REFUNDED','AUTO_REFUNDED') AND o.order_status<>'REFUNDED')) AS invalid_returns,
    (SELECT COUNT(*) FROM order_item i
        JOIN sales_order o ON o.order_id=i.order_id
        JOIN checkout_group g ON g.group_id=o.group_id
        LEFT JOIN settlement f ON f.order_id=i.order_id
        LEFT JOIN stock_log l ON l.order_id=i.order_id AND l.product_id=i.product_id AND l.change_type='REFUND'
        -- 迁移前普通退款可能已计入期初余额。已存在的回补仍要核对店铺与数量。
        WHERE ((f.refund_type IN ('RETURN','DISPUTE_DIRECT')
                OR (f.refund_type='DIRECT' AND g.pay_status<>'LEGACY')) AND l.order_id IS NULL)
           OR (l.order_id IS NOT NULL AND (f.order_id IS NULL OR f.refund_type IN ('DISPUTE_INSPECTION','TIMEOUT')
               OR l.shop_id<>o.shop_id OR l.delta<>i.quantity))) AS invalid_restock,
    (SELECT COUNT(*) FROM after_sale_dispute d
        LEFT JOIN order_return t ON t.return_id=d.return_id AND t.order_id=d.order_id
        LEFT JOIN order_refund r ON r.refund_id=d.refund_id AND r.order_id=d.order_id
        WHERE (d.kind='DIRECT' AND NOT (r.status <=> 'REJECTED'))
           OR (d.kind='INSPECTION' AND NOT (t.status <=> 'INSPECTION_FAILED'))
           OR (d.kind='RETURN' AND (t.return_id IS NULL OR (d.status='APPROVED')<>(t.status<>'REJECTED')))
           OR (d.status<>'PENDING' AND d.decided_at<d.proof_deadline
               AND (d.buyer_proof IS NULL OR d.merchant_proof IS NULL)))
        AS invalid_disputes,
    (SELECT COUNT(*) FROM order_return t
        WHERE (t.status IN ('AWAITING_RETURN','WAIT_ADDRESS','RECEIVED') AND t.deadline_at IS NULL)
           OR (t.status='WAIT_ADDRESS' AND NOT EXISTS (
               SELECT 1 FROM after_sale_dispute d WHERE d.return_id=t.return_id AND d.kind='RETURN' AND d.status='APPROVED'))
           OR (t.status='AUTO_REFUNDED' AND (t.auto_refunded_at<t.deadline_at OR t.deadline_at IS NULL))
           OR (t.status='EXPIRED' AND (t.deadline_at>NOW(6) OR t.deadline_at IS NULL))) AS invalid_deadlines;

-- 只在刚完成整库初始化时比对 8、7、3、123.30、106。日常运行后按实际业务核对。
SELECT (SELECT COUNT(*) FROM product) AS products,
       (SELECT COUNT(*) FROM v_active_product) AS visible_products,
       (SELECT COUNT(*) FROM sales_order) AS orders_total,
       (SELECT SUM(order_amount) FROM v_order_detail) AS order_lines_amount,
       (SELECT SUM(stock_qty) FROM product) AS total_stock;

-- 客服对账。正常结果四项均为 0。商品改名后仍保留咨询时的名称。
SELECT
    (SELECT COUNT(*) FROM support_conversation c LEFT JOIN shop s ON s.shop_id=c.shop_id
        WHERE (c.channel='MERCHANT')<>(c.shop_id IS NOT NULL) OR s.owner_id=c.customer_id
           OR (c.channel='MERCHANT' AND c.status<>'OPEN')
           OR NOT EXISTS (SELECT 1 FROM support_message m WHERE m.conversation_id=c.conversation_id)
        ) AS invalid_conversations,
    (SELECT COUNT(*) FROM support_message m JOIN support_conversation c ON c.conversation_id=m.conversation_id
        LEFT JOIN shop s ON s.shop_id=c.shop_id
        WHERE (m.sender_role='CUSTOMER' AND m.sender_id<>c.customer_id)
           OR (m.sender_role='MERCHANT' AND NOT (m.sender_id <=> s.owner_id))
           OR (m.sender_role='ADMIN' AND c.channel<>'PLATFORM')
           OR NOT EXISTS (SELECT 1 FROM user_role r
                WHERE r.user_id=m.sender_id AND r.role_code=LOWER(m.sender_role))
        ) AS invalid_message_senders,
    (SELECT COUNT(*) FROM support_message m JOIN support_conversation c ON c.conversation_id=m.conversation_id
        LEFT JOIN sales_order o ON o.order_id=m.order_id
        LEFT JOIN product p ON p.product_id=m.product_id
        WHERE (m.product_id IS NULL)<>(m.product_name IS NULL)
           OR (m.product_id IS NOT NULL AND NOT (p.shop_id <=> c.shop_id))
           OR (m.order_id IS NOT NULL AND (o.user_id<>c.customer_id
                OR (c.channel='MERCHANT' AND o.shop_id<>c.shop_id)))
           OR (m.order_id IS NOT NULL AND m.product_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM order_item i WHERE i.order_id=m.order_id AND i.product_id=m.product_id))
           OR (m.sender_role<>'CUSTOMER' AND (m.product_id IS NOT NULL OR m.order_id IS NOT NULL))
        ) AS invalid_message_contexts,
    (SELECT COUNT(*) FROM support_conversation c
        WHERE (c.customer_read_id>0 AND NOT EXISTS (SELECT 1 FROM support_message m
                WHERE m.conversation_id=c.conversation_id AND m.message_id=c.customer_read_id))
           OR (c.service_read_id>0 AND NOT EXISTS (SELECT 1 FROM support_message m
                WHERE m.conversation_id=c.conversation_id AND m.message_id=c.service_read_id))
        ) AS invalid_read_positions;
