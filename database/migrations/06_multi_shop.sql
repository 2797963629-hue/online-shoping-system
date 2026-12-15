-- 第一轮升级 / MySQL 8.4。先备份，停止应用写入，在已执行 01、02、05 的库中整文件运行。
USE shopping_lab;
SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `role` (
    role_code VARCHAR(10) PRIMARY KEY,
    role_name VARCHAR(24) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

INSERT INTO `role` VALUES ('customer','顾客'), ('merchant','商家'), ('admin','平台管理员')
ON DUPLICATE KEY UPDATE role_name = `role`.role_name;

CREATE TABLE IF NOT EXISTS user_role (
    user_id INT UNSIGNED NOT NULL,
    role_code VARCHAR(10) NOT NULL,
    PRIMARY KEY (user_id, role_code),
    FOREIGN KEY (user_id) REFERENCES user_account(user_id),
    FOREIGN KEY (role_code) REFERENCES `role`(role_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS shop (
    shop_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    owner_id INT UNSIGNED NOT NULL UNIQUE,
    shop_name VARCHAR(64) NOT NULL UNIQUE,
    introduction VARCHAR(300) NOT NULL,
    enabled TINYINT NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    FOREIGN KEY (owner_id) REFERENCES user_account(user_id),
    CHECK (CHAR_LENGTH(TRIM(shop_name)) > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS shop_application (
    application_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    applicant_id INT UNSIGNED NOT NULL,
    request_id BINARY(16) NOT NULL,
    shop_name VARCHAR(64) NOT NULL,
    introduction VARCHAR(300) NOT NULL,
    status ENUM('PENDING','APPROVED','REJECTED') NOT NULL DEFAULT 'PENDING',
    requested_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    reviewed_by INT UNSIGNED,
    reviewed_at DATETIME(6),
    rejection_reason VARCHAR(200),
    pending_user INT UNSIGNED GENERATED ALWAYS AS (IF(status='PENDING',applicant_id,NULL)) STORED,
    UNIQUE (pending_user),
    UNIQUE (applicant_id, request_id),
    KEY ix_application_history (applicant_id, application_id),
    FOREIGN KEY (applicant_id) REFERENCES user_account(user_id),
    FOREIGN KEY (reviewed_by) REFERENCES user_account(user_id),
    CHECK (CHAR_LENGTH(TRIM(shop_name)) > 0 AND CHAR_LENGTH(TRIM(introduction)) > 0),
    CHECK ((status='PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL)
        OR (status='APPROVED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND rejection_reason IS NULL)
        OR (status='REJECTED' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL
            AND rejection_reason IS NOT NULL AND CHAR_LENGTH(TRIM(rejection_reason)) > 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- DDL 会自动提交。分步检测列和约束，重跑只回填尚未分配的记录。
DROP PROCEDURE IF EXISTS lab_upgrade_shops_v1;
DELIMITER $$
CREATE PROCEDURE lab_upgrade_shops_v1()
SQL SECURITY INVOKER
BEGIN
    DECLARE legacy_shop INT UNSIGNED;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    IF NOT EXISTS (SELECT 1 FROM information_schema.tables
                   WHERE table_schema=DATABASE() AND table_name='order_refund') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Run 05_refunds.sql first';
    END IF;

    START TRANSACTION;
    SELECT MAX(s.shop_id) INTO legacy_shop FROM shop s JOIN user_account u ON u.user_id=s.owner_id
    WHERE u.login_name='shop_owner' AND s.shop_name='日用小铺';
    IF legacy_shop IS NULL THEN
        IF EXISTS (SELECT 1 FROM user_account WHERE login_name='shop_owner') THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Existing login shop_owner: choose a fresh demo login in this migration';
        END IF;
        INSERT INTO user_account(login_name,password_hash,role_code)
        VALUES ('shop_owner','pbkdf2_sha256$600000$Ar/SpQjzrUFVSGwAKCaTrg==$HJZg5bWDUIJGB4Mdii3YmymD+lkeeGCbVYxWnkFC2qE=','customer');
        INSERT INTO shop(owner_id,shop_name,introduction) VALUES (LAST_INSERT_ID(),'日用小铺','日用百货、文具和数码配件');
        SET legacy_shop=LAST_INSERT_ID();
    END IF;
    INSERT INTO user_role(user_id,role_code)
    SELECT u.user_id,u.role_code FROM user_account u
    LEFT JOIN user_role r ON r.user_id=u.user_id AND r.role_code=u.role_code WHERE r.user_id IS NULL;
    INSERT INTO user_role(user_id,role_code)
    SELECT s.owner_id,'merchant' FROM shop s
    LEFT JOIN user_role r ON r.user_id=s.owner_id AND r.role_code='merchant' WHERE r.user_id IS NULL;
    COMMIT;

    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='product' AND column_name='shop_id') THEN
        ALTER TABLE product ADD shop_id INT UNSIGNED NULL,
            ADD blocked TINYINT NOT NULL DEFAULT 0 CHECK (blocked IN (0,1));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=DATABASE()
                   AND table_name='sales_order' AND column_name='shop_id') THEN
        ALTER TABLE sales_order ADD shop_id INT UNSIGNED NULL;
    END IF;
    UPDATE product SET shop_id=legacy_shop WHERE shop_id IS NULL;
    UPDATE sales_order SET shop_id=legacy_shop WHERE shop_id IS NULL;
    IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_schema=DATABASE()
                   AND table_name='product' AND constraint_name='fk_product_shop') THEN
        ALTER TABLE product MODIFY shop_id INT UNSIGNED NOT NULL,
            ADD INDEX ix_product_shop(shop_id, product_id),
            ADD CONSTRAINT fk_product_shop FOREIGN KEY(shop_id) REFERENCES shop(shop_id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.table_constraints WHERE constraint_schema=DATABASE()
                   AND table_name='sales_order' AND constraint_name='fk_order_shop') THEN
        ALTER TABLE sales_order MODIFY shop_id INT UNSIGNED NOT NULL,
            ADD INDEX ix_order_shop(shop_id,created_at,order_id),
            ADD CONSTRAINT fk_order_shop FOREIGN KEY(shop_id) REFERENCES shop(shop_id);
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_shops_v1();
DROP PROCEDURE IF EXISTS lab_upgrade_shops_v1;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_active_product AS
SELECT p.product_id,p.product_name,p.category_id,c.category_name,p.unit_price,p.stock_qty,s.shop_id,s.shop_name
FROM product p JOIN category c ON c.category_id=p.category_id JOIN shop s ON s.shop_id=p.shop_id
WHERE p.is_active=1 AND p.blocked=0 AND s.enabled=1;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_order_detail AS
SELECT o.order_id,o.user_id,o.created_at,p.product_id,p.product_name,
       i.quantity,i.sale_price,i.quantity*i.sale_price AS order_amount,s.shop_id,s.shop_name
FROM sales_order o JOIN order_item i ON i.order_id=o.order_id
JOIN product p ON p.product_id=i.product_id JOIN shop s ON s.shop_id=o.shop_id;

SELECT (SELECT COUNT(*) FROM shop) AS shops, (SELECT COUNT(*) FROM product) AS products,
       (SELECT COUNT(*) FROM sales_order) AS orders_total, (SELECT COUNT(*) FROM order_refund) AS refund_rows,
       (SELECT COUNT(*) FROM sales_order o JOIN order_item i USING(order_id)
         JOIN product p USING(product_id) WHERE p.shop_id<>o.shop_id) AS shop_mismatches;
