-- 第四轮补充，MySQL 8.4。完成 09 后整文件运行。只新增日志表，不改动已有状态。
USE shopping_lab;
SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS admin_action_log (
    log_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    admin_id INT UNSIGNED NOT NULL,
    action_type ENUM('SHOP_PAUSE','SHOP_RESUME','PRODUCT_BLOCK','PRODUCT_UNBLOCK',
                     'APPLICATION_APPROVE','APPLICATION_REJECT','CATEGORY_CREATE') NOT NULL,
    shop_id INT UNSIGNED,
    product_id INT UNSIGNED,
    application_id BIGINT UNSIGNED,
    category_id INT UNSIGNED,
    target_name VARCHAR(120) NOT NULL,
    reason VARCHAR(200),
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    KEY ix_admin_shop_events (shop_id,product_id,log_id),
    KEY ix_admin_product_events (product_id,log_id),
    KEY ix_admin_action (action_type,log_id),
    FOREIGN KEY (admin_id) REFERENCES user_account(user_id),
    FOREIGN KEY (shop_id) REFERENCES shop(shop_id),
    FOREIGN KEY (product_id) REFERENCES product(product_id),
    FOREIGN KEY (application_id) REFERENCES shop_application(application_id),
    FOREIGN KEY (category_id) REFERENCES category(category_id),
    CONSTRAINT ck_admin_target CHECK (
        (action_type IN ('SHOP_PAUSE','SHOP_RESUME') AND shop_id IS NOT NULL AND product_id IS NULL
         AND application_id IS NULL AND category_id IS NULL)
        OR (action_type IN ('PRODUCT_BLOCK','PRODUCT_UNBLOCK') AND shop_id IS NOT NULL AND product_id IS NOT NULL
         AND application_id IS NULL AND category_id IS NULL)
        OR (action_type IN ('APPLICATION_APPROVE','APPLICATION_REJECT') AND application_id IS NOT NULL
         AND shop_id IS NULL AND product_id IS NULL AND category_id IS NULL)
        OR (action_type='CATEGORY_CREATE' AND category_id IS NOT NULL AND application_id IS NULL
         AND shop_id IS NULL AND product_id IS NULL)
    ),
    CONSTRAINT ck_admin_reason CHECK (
        (reason IS NULL AND action_type NOT IN ('SHOP_PAUSE','PRODUCT_BLOCK','APPLICATION_REJECT'))
        OR (reason IS NOT NULL AND CHAR_LENGTH(TRIM(reason))>0)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SELECT COUNT(*) AS logged_actions FROM admin_action_log;
