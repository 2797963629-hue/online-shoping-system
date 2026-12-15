-- 第四轮 v1。停服备份，完成 08 后在 DataGrip 整文件运行。DDL 会隐式提交。
USE shopping_lab;
SET NAMES utf8mb4;

SELECT COUNT(*) AS orders_before, (SELECT SUM(quantity*sale_price) FROM order_item) AS amount_before,
       (SELECT SUM(refund_amount) FROM order_refund) AS refunds_before,
       (SELECT SUM(stock_qty) FROM product) AS stock_before FROM sales_order;

DROP PROCEDURE IF EXISTS lab_upgrade_fulfillment_v1;
DELIMITER $$
CREATE PROCEDURE lab_upgrade_fulfillment_v1()
SQL SECURITY INVOKER
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='checkout_group' AND column_name='pay_status') THEN
        ALTER TABLE checkout_group
            ADD pay_status ENUM('LEGACY','UNPAID','PAID','CANCELLED','EXPIRED') NOT NULL DEFAULT 'LEGACY',
            ADD expires_at DATETIME(6),
            ADD KEY ix_payment_deadline(pay_status,expires_at,group_id),
            ADD CONSTRAINT ck_group_deadline CHECK ((pay_status='LEGACY')=(expires_at IS NULL));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='sales_order' AND column_name='order_status') THEN
        ALTER TABLE sales_order ADD order_status
            ENUM('LEGACY','UNPAID','TO_SHIP','SHIPPED','COMPLETED','CANCELLED','EXPIRED','REFUNDED')
            NOT NULL DEFAULT 'LEGACY';
    END IF;
    UPDATE sales_order o JOIN order_refund r ON o.order_id=r.order_id
       SET o.order_status='REFUNDED' WHERE o.order_status='LEGACY' AND r.status='APPROVED';

    -- 仅替换 07 中限制变动类型的检查，保留数量守恒和唯一键。旧 SALE 流水保持不变。
    IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE table_schema=DATABASE()
                   AND table_name='stock_log' AND constraint_name='ck_stock_event') THEN
        ALTER TABLE stock_log DROP CHECK stock_log_chk_2,
            MODIFY change_type ENUM('OPENING','MANUAL','SALE','REFUND','RESERVE','RELEASE') NOT NULL,
            ADD CONSTRAINT ck_stock_event CHECK (
                (change_type='OPENING' AND actor_id IS NULL AND before_qty=0 AND request_id IS NULL AND order_id IS NULL)
                OR (change_type='MANUAL' AND actor_id IS NOT NULL AND delta<>0 AND request_id IS NOT NULL AND order_id IS NULL)
                OR (request_id IS NULL AND order_id IS NOT NULL AND (
                    (change_type IN ('SALE','RESERVE') AND actor_id IS NOT NULL AND delta<0)
                    OR (change_type='REFUND' AND actor_id IS NOT NULL AND delta>0)
                    OR (change_type='RELEASE' AND delta>0))));
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_fulfillment_v1();
DROP PROCEDURE lab_upgrade_fulfillment_v1;

-- 仅记录实际执行过的本地模拟付款，历史订单不伪造支付流水。
CREATE TABLE IF NOT EXISTS payment_record (
    group_id BIGINT UNSIGNED PRIMARY KEY,
    paid_amount DECIMAL(26,2) NOT NULL,
    paid_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (group_id) REFERENCES checkout_group(group_id),
    CHECK (paid_amount >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS shipment (
    order_id BIGINT UNSIGNED PRIMARY KEY,
    tracking_no VARCHAR(64) NOT NULL,
    shipped_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (order_id) REFERENCES sales_order(order_id),
    CHECK (CHAR_LENGTH(TRIM(tracking_no)) BETWEEN 1 AND 64)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS order_status_log (
    event_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    order_id BIGINT UNSIGNED NOT NULL,
    actor_id INT UNSIGNED,
    from_status VARCHAR(16),
    to_status VARCHAR(16) NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (order_id) REFERENCES sales_order(order_id),
    FOREIGN KEY (actor_id) REFERENCES user_account(user_id),
    UNIQUE KEY uq_order_transition(order_id,to_status),
    KEY ix_order_events(order_id,event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 此时间为迁移登记时间，旧订单成交时间仍保留在 sales_order。
INSERT INTO order_status_log(order_id,to_status)
SELECT o.order_id,o.order_status FROM sales_order o JOIN checkout_group g ON g.group_id=o.group_id
WHERE g.pay_status='LEGACY' AND NOT EXISTS
    (SELECT 1 FROM order_status_log l WHERE l.order_id=o.order_id);

SELECT '09_fulfillment_v1' AS migration, COUNT(*) AS orders_after,
       (SELECT SUM(quantity*sale_price) FROM order_item) AS amount_after,
       (SELECT SUM(refund_amount) FROM order_refund) AS refunds_after,
       (SELECT SUM(stock_qty) FROM product) AS stock_after,
       (SELECT COUNT(*) FROM checkout_group g LEFT JOIN payment_record p ON g.group_id=p.group_id
        WHERE (g.pay_status='PAID')<>(p.group_id IS NOT NULL)
           OR p.paid_amount<>(SELECT SUM(i.quantity*i.sale_price) FROM sales_order o
               JOIN order_item i ON i.order_id=o.order_id WHERE o.group_id=g.group_id)) AS invalid_payments,
       (SELECT COUNT(*) FROM sales_order o JOIN checkout_group g ON g.group_id=o.group_id
        WHERE (g.pay_status IN ('UNPAID','CANCELLED','EXPIRED') AND o.order_status<>g.pay_status)
           OR (g.pay_status='PAID' AND o.order_status NOT IN ('TO_SHIP','SHIPPED','COMPLETED','REFUNDED'))
           OR (o.order_status IN ('SHIPPED','COMPLETED'))<>EXISTS (SELECT 1 FROM shipment s WHERE s.order_id=o.order_id)
           OR NOT EXISTS (SELECT 1 FROM order_status_log l WHERE l.order_id=o.order_id AND l.to_status=o.order_status)
       ) AS invalid_orders,
       (SELECT COUNT(*) FROM product p WHERE p.stock_qty<>COALESCE(
          (SELECT SUM(l.delta) FROM stock_log l WHERE l.product_id=p.product_id),0)) AS stock_mismatches
FROM sales_order;
