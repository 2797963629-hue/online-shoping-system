-- MySQL 8.4。先完成 12。仅补建客服表，可重复运行，保留会话、消息和已读位置。
USE shopping_lab;
SET NAMES utf8mb4;

-- 同一顾客每店一条，平台使用生成列避免 NULL 绕过唯一键。
CREATE TABLE IF NOT EXISTS support_conversation (
    conversation_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    customer_id INT UNSIGNED NOT NULL,
    channel ENUM('MERCHANT','PLATFORM') NOT NULL,
    shop_id INT UNSIGNED NULL,
    platform_customer INT UNSIGNED GENERATED ALWAYS AS
        (IF(channel='PLATFORM',customer_id,NULL)) STORED,
    status ENUM('OPEN','RESOLVED') NOT NULL DEFAULT 'OPEN',
    customer_read_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    service_read_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id),
    UNIQUE KEY uq_support_customer_shop (customer_id,shop_id),
    UNIQUE KEY uq_support_platform_customer (platform_customer),
    KEY ix_support_shop (shop_id,conversation_id),
    KEY ix_support_channel (channel,conversation_id),
    CONSTRAINT fk_support_customer FOREIGN KEY (customer_id) REFERENCES user_account(user_id),
    CONSTRAINT fk_support_shop FOREIGN KEY (shop_id) REFERENCES shop(shop_id),
    CONSTRAINT ck_support_channel CHECK ((channel='MERCHANT')=(shop_id IS NOT NULL)),
    CONSTRAINT ck_support_resolved CHECK (channel='PLATFORM' OR status='OPEN')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS support_message (
    message_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    conversation_id BIGINT UNSIGNED NOT NULL,
    sender_id INT UNSIGNED NOT NULL,
    sender_role ENUM('CUSTOMER','MERCHANT','ADMIN') NOT NULL,
    request_id BINARY(16) NOT NULL,
    content VARCHAR(1000) NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    product_id INT UNSIGNED NULL,
    product_name VARCHAR(120) NULL,
    order_id BIGINT UNSIGNED NULL,
    PRIMARY KEY (message_id),
    UNIQUE KEY uq_support_sender_request (sender_id,request_id),
    KEY ix_support_history (conversation_id,message_id,sender_role),
    CONSTRAINT fk_support_conversation FOREIGN KEY (conversation_id) REFERENCES support_conversation(conversation_id),
    CONSTRAINT fk_support_sender FOREIGN KEY (sender_id) REFERENCES user_account(user_id),
    CONSTRAINT fk_support_product FOREIGN KEY (product_id) REFERENCES product(product_id),
    CONSTRAINT fk_support_order FOREIGN KEY (order_id) REFERENCES sales_order(order_id),
    CONSTRAINT ck_support_text CHECK (CHAR_LENGTH(TRIM(content)) BETWEEN 1 AND 1000),
    CONSTRAINT ck_support_snapshot CHECK ((product_id IS NULL)=(product_name IS NULL)),
    CONSTRAINT ck_support_context CHECK (sender_role='CUSTOMER' OR (product_id IS NULL AND order_id IS NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SELECT (SELECT COUNT(*) FROM support_conversation) AS conversations,
       (SELECT COUNT(*) FROM support_message) AS messages;
