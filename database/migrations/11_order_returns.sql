-- 第五轮售后与统计。MySQL 8.4，完成 10 后整文件运行。保留原订单、直接退款和库存流水。
USE shopping_lab;
SET NAMES utf8mb4;

-- 支持待审核时撤销并重新提交。原申请留档，同一订单最多一笔有效申请。
DELIMITER $$
CREATE PROCEDURE lab_upgrade_direct_refund_v11()
SQL SECURITY INVOKER
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='order_refund' AND column_name='active_order') THEN
        ALTER TABLE order_refund
            DROP CHECK ck_refund_decision,
            MODIFY status ENUM('PENDING','APPROVED','REJECTED','WITHDRAWN') NOT NULL DEFAULT 'PENDING',
            ADD COLUMN request_id BINARY(16),
            ADD COLUMN withdrawn_at DATETIME(6),
            ADD COLUMN active_order BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status='WITHDRAWN',NULL,order_id)) STORED,
            ADD KEY ix_refund_history(order_id,refund_id),
            DROP KEY uq_refund_order,
            ADD UNIQUE KEY uq_refund_active(active_order),
            ADD UNIQUE KEY uq_refund_request(order_id,request_id),
            ADD CONSTRAINT ck_refund_decision_v11 CHECK (
                (status='WITHDRAWN')=(withdrawn_at IS NOT NULL)
                AND (status IN ('PENDING','WITHDRAWN'))=(reviewed_at IS NULL)
                AND (reviewed_at IS NULL)=(reviewed_by IS NULL)
                AND (status='REJECTED')=(rejection_reason IS NOT NULL)
                AND (rejection_reason IS NULL OR CHAR_LENGTH(TRIM(rejection_reason))>0)
            );
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_direct_refund_v11();
DROP PROCEDURE lab_upgrade_direct_refund_v11;

-- 每个店铺订单只允许一笔未撤销的退货，保留撤销记录和请求号，重试不会再次发起退货。
CREATE TABLE IF NOT EXISTS order_return (
    return_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    order_id BIGINT UNSIGNED NOT NULL,
    request_id BINARY(16) NOT NULL,
    reason VARCHAR(200) NOT NULL,
    refund_amount DECIMAL(26,2) NOT NULL,
    status ENUM('REQUESTED','AWAITING_RETURN','IN_TRANSIT','REFUNDED','REJECTED','INSPECTION_FAILED','WITHDRAWN')
        NOT NULL DEFAULT 'REQUESTED',
    requested_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    reviewed_by INT UNSIGNED,
    reviewed_at DATETIME(6),
    return_address VARCHAR(300),
    rejection_reason VARCHAR(200),
    carrier VARCHAR(40),
    tracking_no VARCHAR(64),
    sent_at DATETIME(6),
    inspected_by INT UNSIGNED,
    inspected_at DATETIME(6),
    inspection_note VARCHAR(200),
    withdrawn_at DATETIME(6),
    active_order BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status='WITHDRAWN',NULL,order_id)) STORED,
    UNIQUE KEY uq_return_active(active_order),
    UNIQUE KEY uq_return_request(order_id,request_id),
    KEY ix_return_history(order_id,return_id),
    KEY ix_return_status(status,return_id),
    CONSTRAINT fk_return_shipment FOREIGN KEY (order_id) REFERENCES shipment(order_id),
    FOREIGN KEY (reviewed_by) REFERENCES user_account(user_id),
    FOREIGN KEY (inspected_by) REFERENCES user_account(user_id),
    CONSTRAINT ck_return_request CHECK (refund_amount>=0 AND CHAR_LENGTH(TRIM(reason))>0),
    CONSTRAINT ck_return_review CHECK (
        (reviewed_by IS NULL)=(reviewed_at IS NULL)
        AND (status='REJECTED')=(rejection_reason IS NOT NULL)
        AND (rejection_reason IS NULL OR CHAR_LENGTH(TRIM(rejection_reason))>0)
        AND (return_address IS NULL OR CHAR_LENGTH(TRIM(return_address))>0)
        AND ((status IN ('REQUESTED','WITHDRAWN') AND reviewed_by IS NULL AND return_address IS NULL)
          OR (status='REJECTED' AND reviewed_by IS NOT NULL AND return_address IS NULL)
          OR (status NOT IN ('REQUESTED','REJECTED') AND reviewed_by IS NOT NULL AND return_address IS NOT NULL))
    ),
    CONSTRAINT ck_return_delivery CHECK (
        (status='WITHDRAWN')=(withdrawn_at IS NOT NULL)
        AND (status IN ('IN_TRANSIT','REFUNDED','INSPECTION_FAILED'))=(sent_at IS NOT NULL)
        AND (sent_at IS NULL)=(carrier IS NULL) AND (sent_at IS NULL)=(tracking_no IS NULL)
        AND (sent_at IS NULL OR (CHAR_LENGTH(TRIM(carrier))>0 AND CHAR_LENGTH(TRIM(tracking_no))>0))
    ),
    CONSTRAINT ck_return_inspection CHECK (
        (status IN ('REFUNDED','INSPECTION_FAILED'))=(inspected_at IS NOT NULL)
        AND (inspected_at IS NULL)=(inspected_by IS NULL)
        AND (inspected_at IS NOT NULL OR inspection_note IS NULL)
        AND (status<>'INSPECTION_FAILED' OR (inspection_note IS NOT NULL AND CHAR_LENGTH(TRIM(inspection_note))>0))
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS after_sale_dispute (
    dispute_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    order_id BIGINT UNSIGNED NOT NULL,
    kind ENUM('DIRECT','RETURN','INSPECTION') NOT NULL,
    refund_id BIGINT UNSIGNED,
    return_id BIGINT UNSIGNED,
    merchant_reason VARCHAR(200) NOT NULL,
    evidence VARCHAR(500) NOT NULL,
    requested_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    status ENUM('PENDING','APPROVED','REJECTED') NOT NULL DEFAULT 'PENDING',
    admin_id INT UNSIGNED,
    decision_note VARCHAR(300),
    decided_at DATETIME(6),
    UNIQUE KEY uq_dispute_direct(refund_id),
    UNIQUE KEY uq_dispute_return(return_id,kind),
    KEY ix_dispute_order(order_id,dispute_id),
    KEY ix_dispute_queue(status,dispute_id),
    FOREIGN KEY (order_id) REFERENCES sales_order(order_id),
    FOREIGN KEY (refund_id) REFERENCES order_refund(refund_id),
    FOREIGN KEY (return_id) REFERENCES order_return(return_id),
    FOREIGN KEY (admin_id) REFERENCES user_account(user_id),
    CONSTRAINT ck_dispute_source CHECK ((kind='DIRECT')=(refund_id IS NOT NULL)
        AND (kind='DIRECT')=(return_id IS NULL) AND CHAR_LENGTH(TRIM(evidence))>0),
    CONSTRAINT ck_dispute_decision CHECK ((status='PENDING')=(admin_id IS NULL)
        AND (admin_id IS NULL)=(decided_at IS NULL) AND (admin_id IS NULL)=(decision_note IS NULL)
        AND (decision_note IS NULL OR CHAR_LENGTH(TRIM(decision_note))>0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_refund_settlement AS
SELECT order_id,refund_amount,reviewed_at AS refunded_at,'DIRECT' AS refund_type
FROM order_refund WHERE status='APPROVED'
UNION ALL
SELECT order_id,refund_amount,inspected_at AS refunded_at,'RETURN' AS refund_type
FROM order_return WHERE status='REFUNDED'
UNION ALL
SELECT d.order_id,COALESCE(r.refund_amount,t.refund_amount),d.decided_at,CONCAT('DISPUTE_',d.kind)
FROM after_sale_dispute d LEFT JOIN order_refund r ON r.refund_id=d.refund_id AND r.order_id=d.order_id
LEFT JOIN order_return t ON t.return_id=d.return_id AND t.order_id=d.order_id
WHERE d.status='APPROVED' AND d.kind IN ('DIRECT','INSPECTION');

SELECT COUNT(*) AS settled_count,COALESCE(SUM(refund_amount),0) AS settled_amount,
       COUNT(*)-COUNT(DISTINCT order_id) AS duplicate_refunds FROM v_refund_settlement;
