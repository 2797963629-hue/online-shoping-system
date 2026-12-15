-- MySQL 8.4，第五轮补充。完成 11 后停写并备份，整文件执行。旧地址快照不转作店铺默认值。
USE shopping_lab;
SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS shop_return_address (
    shop_id INT UNSIGNED PRIMARY KEY,
    recipient VARCHAR(40) NOT NULL,
    phone VARCHAR(24) NOT NULL,
    location VARCHAR(220) NOT NULL,
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    CONSTRAINT fk_return_address_shop FOREIGN KEY (shop_id) REFERENCES shop(shop_id),
    CONSTRAINT ck_shop_address CHECK (CHAR_LENGTH(TRIM(recipient))>0 AND CHAR_LENGTH(TRIM(location))>0
        AND CHAR_LENGTH(TRIM(phone)) BETWEEN 7 AND 24)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

DELIMITER $$
CREATE PROCEDURE lab_upgrade_arbitration_v12()
SQL SECURITY INVOKER
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='order_return' AND column_name='deadline_at') THEN
        ALTER TABLE order_return
            DROP CHECK ck_return_review, DROP CHECK ck_return_delivery,
            MODIFY status ENUM('REQUESTED','AWAITING_RETURN','IN_TRANSIT','REFUNDED','REJECTED','INSPECTION_FAILED','WITHDRAWN','WAIT_ADDRESS','RECEIVED','EXPIRED','AUTO_REFUNDED')
                NOT NULL DEFAULT 'REQUESTED',
            ADD deadline_at DATETIME(6),
            ADD received_at DATETIME(6),
            ADD auto_refunded_at DATETIME(6),
            ADD KEY ix_return_due(status,deadline_at,return_id),
            ADD CONSTRAINT ck_return_review_v12 CHECK (
                (reviewed_by IS NULL)=(reviewed_at IS NULL)
                AND (status='REJECTED')=(rejection_reason IS NOT NULL)
                AND (rejection_reason IS NULL OR CHAR_LENGTH(TRIM(rejection_reason))>0)
                AND (return_address IS NULL OR CHAR_LENGTH(TRIM(return_address))>0)
                AND ((status IN ('REQUESTED','WITHDRAWN') AND reviewed_by IS NULL AND return_address IS NULL)
                  OR (status='REJECTED' AND reviewed_by IS NOT NULL AND return_address IS NULL)
                  OR (status='WAIT_ADDRESS' AND reviewed_by IS NOT NULL AND return_address IS NULL)
                  OR (status IN ('WITHDRAWN','AUTO_REFUNDED') AND reviewed_by IS NOT NULL)
                  OR (status NOT IN ('REQUESTED','REJECTED','WAIT_ADDRESS') AND reviewed_by IS NOT NULL AND return_address IS NOT NULL))
            ),
            ADD CONSTRAINT ck_return_delivery_v12 CHECK (
                (status='WITHDRAWN')=(withdrawn_at IS NOT NULL)
                AND (status IN ('IN_TRANSIT','RECEIVED','REFUNDED','INSPECTION_FAILED') OR (status='AUTO_REFUNDED' AND received_at IS NOT NULL))=(sent_at IS NOT NULL)
                AND (sent_at IS NULL)=(carrier IS NULL) AND (sent_at IS NULL)=(tracking_no IS NULL)
                AND (sent_at IS NULL OR (CHAR_LENGTH(TRIM(carrier))>0 AND CHAR_LENGTH(TRIM(tracking_no))>0))
            ),
            ADD CONSTRAINT ck_return_timeout CHECK (
                (status='AUTO_REFUNDED')=(auto_refunded_at IS NOT NULL)
                AND (status<>'RECEIVED' OR received_at IS NOT NULL)
                AND (received_at IS NULL OR (sent_at IS NOT NULL AND status IN ('RECEIVED','REFUNDED','INSPECTION_FAILED','AUTO_REFUNDED')))
                AND (status<>'AUTO_REFUNDED' OR (received_at IS NULL)=(return_address IS NULL))
                AND (status NOT IN ('WAIT_ADDRESS','RECEIVED') OR deadline_at IS NOT NULL)
            );
    END IF;
    -- 旧版等待寄回的订单从迁移时起有完整 7 天，历史已寄回订单从商家实际签收起计时。
    UPDATE order_return SET deadline_at=DATE_ADD(NOW(6),INTERVAL 7 DAY)
    WHERE status='AWAITING_RETURN' AND deadline_at IS NULL;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='after_sale_dispute' AND column_name='proof_request') THEN
        ALTER TABLE after_sale_dispute
            ADD opened_by_role ENUM('CUSTOMER','MERCHANT') NOT NULL DEFAULT 'CUSTOMER',
            ADD proof_request VARCHAR(300),
            ADD requested_by INT UNSIGNED,
            ADD proof_deadline DATETIME(6),
            ADD buyer_proof VARCHAR(500),
            ADD merchant_proof VARCHAR(500),
            ADD CONSTRAINT fk_dispute_requester FOREIGN KEY (requested_by) REFERENCES user_account(user_id),
            ADD CONSTRAINT ck_dispute_proof CHECK (
                (opened_by_role='CUSTOMER' OR kind='INSPECTION')
                AND (proof_request IS NULL)=(requested_by IS NULL)
                AND (proof_request IS NULL)=(proof_deadline IS NULL)
                AND (proof_request IS NOT NULL OR (buyer_proof IS NULL AND merchant_proof IS NULL))
            );
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_arbitration_v12();
DROP PROCEDURE lab_upgrade_arbitration_v12;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_refund_settlement AS
SELECT order_id,refund_amount,reviewed_at AS refunded_at,'DIRECT' AS refund_type
FROM order_refund WHERE status='APPROVED'
UNION ALL
SELECT order_id,refund_amount,inspected_at AS refunded_at,'RETURN' AS refund_type
FROM order_return WHERE status='REFUNDED'
UNION ALL
SELECT order_id,refund_amount,auto_refunded_at,'TIMEOUT'
FROM order_return WHERE status='AUTO_REFUNDED'
UNION ALL
SELECT d.order_id,COALESCE(r.refund_amount,t.refund_amount),d.decided_at,CONCAT('DISPUTE_',d.kind)
FROM after_sale_dispute d LEFT JOIN order_refund r ON r.refund_id=d.refund_id AND r.order_id=d.order_id
LEFT JOIN order_return t ON t.return_id=d.return_id AND t.order_id=d.order_id
WHERE d.status='APPROVED' AND d.kind IN ('DIRECT','INSPECTION');

SELECT COUNT(*) AS settled_count,COALESCE(SUM(refund_amount),0) AS settled_amount,
       COUNT(*)-COUNT(DISTINCT order_id) AS duplicate_refunds FROM v_refund_settlement;
