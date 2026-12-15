-- 在 DataGrip 中对已完成 01_schema.sql 的实验库整文件执行，可重复执行。
USE shopping_lab;
CREATE TABLE IF NOT EXISTS order_refund (
    order_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    reason VARCHAR(200) NOT NULL,
    refund_amount DECIMAL(22,2) NOT NULL,
    status ENUM('PENDING', 'APPROVED', 'REJECTED') NOT NULL DEFAULT 'PENDING',
    requested_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    reviewed_by INT UNSIGNED NULL,
    reviewed_at DATETIME(6) NULL,
    rejection_reason VARCHAR(200) NULL,
    KEY ix_refund_queue (status, requested_at, order_id),
    CONSTRAINT fk_refund_order FOREIGN KEY (order_id) REFERENCES order_item(order_id),
    CONSTRAINT fk_refund_reviewer FOREIGN KEY (reviewed_by) REFERENCES user_account(user_id),
    CONSTRAINT ck_refund_amount CHECK (refund_amount >= 0),
    CONSTRAINT ck_refund_reason CHECK (CHAR_LENGTH(TRIM(reason)) > 0),
    CONSTRAINT ck_refund_decision CHECK (
        (status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL)
        OR (status = 'APPROVED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND rejection_reason IS NULL)
        OR (status = 'REJECTED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
            AND rejection_reason IS NOT NULL AND CHAR_LENGTH(TRIM(rejection_reason)) > 0)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
