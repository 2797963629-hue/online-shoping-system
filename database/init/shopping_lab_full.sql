-- MySQL 8.4。仅供新建空库使用，相当于依次执行 01、02、05 至 14。
-- 旧库请使用 migrations。整文件运行，已有表或视图时不会导入或覆盖数据。
CREATE DATABASE IF NOT EXISTS shopping_lab CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE shopping_lab;
SET NAMES utf8mb4;
SET SESSION time_zone = '+08:00';

DELIMITER $$
CREATE PROCEDURE lab_bootstrap_shopping_v14()
SQL SECURITY INVOKER
bootstrap: BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE()) THEN
        SELECT 'SKIPPED_NONEMPTY' AS init_status;
        LEAVE bootstrap;
    END IF;

    -- 先建被引用的表。DDL 会自动提交，失败时应先检查已建对象。
    CREATE TABLE `user_account` (
      `user_id` int unsigned NOT NULL AUTO_INCREMENT,
      `login_name` varchar(64) NOT NULL,
      `password_hash` varchar(255) NOT NULL,
      `role_code` varchar(10) NOT NULL,
      PRIMARY KEY (`user_id`),
      UNIQUE KEY `uq_account_login` (`login_name`),
      CONSTRAINT `ck_account_login` CHECK ((char_length(trim(`login_name`)) > 0)),
      CONSTRAINT `ck_account_role` CHECK ((cast(`role_code` as char charset binary) in (_utf8mb4'customer',_utf8mb4'admin')))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `role` (
      `role_code` varchar(10) NOT NULL,
      `role_name` varchar(24) NOT NULL,
      PRIMARY KEY (`role_code`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `user_role` (
      `user_id` int unsigned NOT NULL,
      `role_code` varchar(10) NOT NULL,
      PRIMARY KEY (`user_id`,`role_code`),
      KEY `role_code` (`role_code`),
      CONSTRAINT `user_role_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `user_role_ibfk_2` FOREIGN KEY (`role_code`) REFERENCES `role` (`role_code`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `category` (
      `category_id` int unsigned NOT NULL AUTO_INCREMENT,
      `category_name` varchar(80) NOT NULL,
      PRIMARY KEY (`category_id`),
      UNIQUE KEY `uq_category_name` (`category_name`),
      CONSTRAINT `ck_category_name` CHECK ((char_length(trim(`category_name`)) > 0))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `shop` (
      `shop_id` int unsigned NOT NULL AUTO_INCREMENT,
      `owner_id` int unsigned NOT NULL,
      `shop_name` varchar(64) NOT NULL,
      `introduction` varchar(300) NOT NULL,
      `enabled` tinyint NOT NULL DEFAULT '1',
      `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (`shop_id`),
      UNIQUE KEY `owner_id` (`owner_id`),
      UNIQUE KEY `shop_name` (`shop_name`),
      CONSTRAINT `shop_ibfk_1` FOREIGN KEY (`owner_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `shop_chk_1` CHECK ((`enabled` in (0,1))),
      CONSTRAINT `shop_chk_2` CHECK ((char_length(trim(`shop_name`)) > 0))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `shop_application` (
      `application_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `applicant_id` int unsigned NOT NULL,
      `request_id` binary(16) NOT NULL,
      `shop_name` varchar(64) NOT NULL,
      `introduction` varchar(300) NOT NULL,
      `status` enum('PENDING','APPROVED','REJECTED') NOT NULL DEFAULT 'PENDING',
      `requested_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      `reviewed_by` int unsigned DEFAULT NULL,
      `reviewed_at` datetime(6) DEFAULT NULL,
      `rejection_reason` varchar(200) DEFAULT NULL,
      `pending_user` int unsigned GENERATED ALWAYS AS (if((`status` = _utf8mb4'PENDING'),`applicant_id`,NULL)) STORED,
      PRIMARY KEY (`application_id`),
      UNIQUE KEY `applicant_id` (`applicant_id`,`request_id`),
      UNIQUE KEY `pending_user` (`pending_user`),
      KEY `ix_application_history` (`applicant_id`,`application_id`),
      KEY `reviewed_by` (`reviewed_by`),
      CONSTRAINT `shop_application_ibfk_1` FOREIGN KEY (`applicant_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `shop_application_ibfk_2` FOREIGN KEY (`reviewed_by`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `shop_application_chk_1` CHECK (((char_length(trim(`shop_name`)) > 0) and (char_length(trim(`introduction`)) > 0))),
      CONSTRAINT `shop_application_chk_2` CHECK ((((`status` = _utf8mb4'PENDING') and (`reviewed_by` is null) and (`reviewed_at` is null) and (`rejection_reason` is null)) or ((`status` = _utf8mb4'APPROVED') and (`reviewed_by` is not null) and (`reviewed_at` is not null) and (`rejection_reason` is null)) or ((`status` = _utf8mb4'REJECTED') and (`reviewed_by` is not null) and (`reviewed_at` is not null) and (`rejection_reason` is not null) and (char_length(trim(`rejection_reason`)) > 0))))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `product` (
      `product_id` int unsigned NOT NULL AUTO_INCREMENT,
      `category_id` int unsigned NOT NULL,
      `product_name` varchar(120) NOT NULL,
      `unit_price` decimal(12,2) NOT NULL,
      `stock_qty` int NOT NULL DEFAULT '0',
      `is_active` tinyint NOT NULL DEFAULT '0',
      `shop_id` int unsigned NOT NULL,
      `blocked` tinyint NOT NULL DEFAULT '0',
      `edit_version` bigint unsigned NOT NULL DEFAULT '0',
      `image_data` mediumblob,
      `description` varchar(2000) NULL,
      `specifications` varchar(500) NULL,
      PRIMARY KEY (`product_id`),
      KEY `ix_product_category_active` (`category_id`,`is_active`),
      KEY `ix_product_shop` (`shop_id`,`product_id`),
      CONSTRAINT `fk_product_category` FOREIGN KEY (`category_id`) REFERENCES `category` (`category_id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
      CONSTRAINT `fk_product_shop` FOREIGN KEY (`shop_id`) REFERENCES `shop` (`shop_id`),
      CONSTRAINT `ck_product_active` CHECK ((`is_active` in (0,1))),
      CONSTRAINT `ck_product_name` CHECK ((char_length(trim(`product_name`)) > 0)),
      CONSTRAINT `ck_product_price` CHECK ((`unit_price` >= 0)),
      CONSTRAINT `ck_product_stock` CHECK ((`stock_qty` >= 0)),
      CONSTRAINT `product_chk_1` CHECK ((`blocked` in (0,1)))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `user_address` (
      `address_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `user_id` int unsigned NOT NULL,
      `recipient` varchar(50) NOT NULL,
      `phone` varchar(24) NOT NULL,
      `location` varchar(250) NOT NULL,
      `revision` int unsigned NOT NULL DEFAULT '1',
      PRIMARY KEY (`address_id`),
      KEY `ix_address_user` (`user_id`,`address_id`),
      CONSTRAINT `user_address_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `user_address_chk_1` CHECK (((char_length(trim(`recipient`)) > 0) and (char_length(trim(`phone`)) > 0) and (char_length(trim(`location`)) > 0)))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `cart_item` (
      `user_id` int unsigned NOT NULL,
      `product_id` int unsigned NOT NULL,
      `quantity` int NOT NULL,
      PRIMARY KEY (`user_id`,`product_id`),
      KEY `product_id` (`product_id`),
      CONSTRAINT `cart_item_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `cart_item_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `product` (`product_id`),
      CONSTRAINT `cart_item_chk_1` CHECK ((`quantity` between 1 and 9999))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `checkout_group` (
      `group_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `user_id` int unsigned NOT NULL,
      `request_id` binary(16) NOT NULL,
      `source` enum('LEGACY','DIRECT','CART') NOT NULL,
      `address_id` bigint unsigned DEFAULT NULL,
      `revision` int unsigned DEFAULT NULL,
      `recipient` varchar(50) DEFAULT NULL,
      `phone` varchar(24) DEFAULT NULL,
      `location` varchar(250) DEFAULT NULL,
      `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      `pay_status` enum('LEGACY','UNPAID','PAID','CANCELLED','EXPIRED') NOT NULL DEFAULT 'LEGACY',
      `expires_at` datetime(6) DEFAULT NULL,
      PRIMARY KEY (`group_id`),
      UNIQUE KEY `uq_group_request` (`user_id`,`request_id`),
      KEY `ix_payment_deadline` (`pay_status`,`expires_at`,`group_id`),
      CONSTRAINT `checkout_group_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `ck_group_deadline` CHECK (((`pay_status` = _utf8mb4'LEGACY') = (`expires_at` is null)))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `sales_order` (
      `order_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `user_id` int unsigned NOT NULL,
      `request_id` binary(16) NOT NULL,
      `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      `shop_id` int unsigned NOT NULL,
      `group_id` bigint unsigned NOT NULL,
      `shop_name` varchar(120) NOT NULL,
      `order_status` enum('LEGACY','UNPAID','TO_SHIP','SHIPPED','COMPLETED','CANCELLED','EXPIRED','REFUNDED') NOT NULL DEFAULT 'LEGACY',
      PRIMARY KEY (`order_id`),
      UNIQUE KEY `uq_group_shop` (`group_id`,`shop_id`),
      KEY `ix_order_user_time` (`user_id`,`created_at` DESC,`order_id` DESC),
      KEY `ix_order_shop` (`shop_id`,`created_at`,`order_id`),
      CONSTRAINT `fk_order_group` FOREIGN KEY (`group_id`) REFERENCES `checkout_group` (`group_id`),
      CONSTRAINT `fk_order_shop` FOREIGN KEY (`shop_id`) REFERENCES `shop` (`shop_id`),
      CONSTRAINT `fk_order_user` FOREIGN KEY (`user_id`) REFERENCES `user_account` (`user_id`) ON DELETE RESTRICT ON UPDATE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `order_item` (
      `order_id` bigint unsigned NOT NULL,
      `product_id` int unsigned NOT NULL,
      `quantity` int NOT NULL,
      `sale_price` decimal(12,2) NOT NULL,
      `product_name` varchar(120) NOT NULL,
      `name_source` enum('BACKFILL','PURCHASE') NOT NULL DEFAULT 'PURCHASE',
      PRIMARY KEY (`order_id`,`product_id`),
      KEY `ix_item_product` (`product_id`),
      CONSTRAINT `fk_item_order` FOREIGN KEY (`order_id`) REFERENCES `sales_order` (`order_id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
      CONSTRAINT `fk_item_product` FOREIGN KEY (`product_id`) REFERENCES `product` (`product_id`) ON DELETE RESTRICT ON UPDATE RESTRICT,
      CONSTRAINT `ck_item_price` CHECK ((`sale_price` >= 0)),
      CONSTRAINT `ck_item_quantity` CHECK ((`quantity` > 0))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `order_refund` (
      `refund_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `order_id` bigint unsigned NOT NULL,
      `reason` varchar(200) NOT NULL,
      `refund_amount` decimal(26,2) NOT NULL,
      `status` enum('PENDING','APPROVED','REJECTED','WITHDRAWN') NOT NULL DEFAULT 'PENDING',
      `requested_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      `reviewed_by` int unsigned DEFAULT NULL,
      `reviewed_at` datetime(6) DEFAULT NULL,
      `rejection_reason` varchar(200) DEFAULT NULL,
      request_id BINARY(16),
      withdrawn_at DATETIME(6),
      active_order BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status='WITHDRAWN',NULL,order_id)) STORED,
      PRIMARY KEY (`refund_id`),
      KEY ix_refund_history(order_id,refund_id),
      UNIQUE KEY uq_refund_active(active_order),
      UNIQUE KEY uq_refund_request(order_id,request_id),
      KEY `ix_refund_queue` (`status`,`requested_at`,`order_id`),
      KEY `fk_refund_reviewer` (`reviewed_by`),
      CONSTRAINT `fk_refund_reviewer` FOREIGN KEY (`reviewed_by`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `fk_refund_sale` FOREIGN KEY (`order_id`) REFERENCES `sales_order` (`order_id`),
      CONSTRAINT `ck_refund_amount` CHECK ((`refund_amount` >= 0)),
      CONSTRAINT ck_refund_decision_v11 CHECK (
          (status='WITHDRAWN')=(withdrawn_at IS NOT NULL)
          AND (status IN ('PENDING','WITHDRAWN'))=(reviewed_at IS NULL)
          AND (reviewed_at IS NULL)=(reviewed_by IS NULL)
          AND (status='REJECTED')=(rejection_reason IS NOT NULL)
          AND (rejection_reason IS NULL OR CHAR_LENGTH(TRIM(rejection_reason))>0)
      ),
      CONSTRAINT `ck_refund_reason` CHECK ((char_length(trim(`reason`)) > 0))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `stock_log` (
      `log_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `shop_id` int unsigned NOT NULL,
      `product_id` int unsigned NOT NULL,
      `actor_id` int unsigned DEFAULT NULL,
      `change_type` enum('OPENING','MANUAL','SALE','REFUND','RESERVE','RELEASE') NOT NULL,
      `before_qty` int NOT NULL,
      `delta` int NOT NULL,
      `after_qty` int NOT NULL,
      `reason` varchar(200) NOT NULL,
      `order_id` bigint unsigned DEFAULT NULL,
      `request_id` binary(16) DEFAULT NULL,
      `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (`log_id`),
      UNIQUE KEY `uq_stock_request` (`shop_id`,`request_id`),
      UNIQUE KEY `uq_stock_trade` (`order_id`,`product_id`,`change_type`),
      KEY `actor_id` (`actor_id`),
      KEY `ix_stock_shop` (`shop_id`,`log_id`),
      KEY `ix_stock_product` (`product_id`,`log_id`),
      CONSTRAINT `stock_log_ibfk_1` FOREIGN KEY (`shop_id`) REFERENCES `shop` (`shop_id`),
      CONSTRAINT `stock_log_ibfk_2` FOREIGN KEY (`product_id`) REFERENCES `product` (`product_id`),
      CONSTRAINT `stock_log_ibfk_3` FOREIGN KEY (`actor_id`) REFERENCES `user_account` (`user_id`),
      CONSTRAINT `stock_log_ibfk_4` FOREIGN KEY (`order_id`) REFERENCES `sales_order` (`order_id`),
      CONSTRAINT `ck_stock_event` CHECK ((((`change_type` = _utf8mb4'OPENING') and (`actor_id` is null) and (`before_qty` = 0) and (`request_id` is null) and (`order_id` is null)) or ((`change_type` = _utf8mb4'MANUAL') and (`actor_id` is not null) and (`delta` <> 0) and (`request_id` is not null) and (`order_id` is null)) or ((`request_id` is null) and (`order_id` is not null) and (((`change_type` in (_utf8mb4'SALE',_utf8mb4'RESERVE')) and (`actor_id` is not null) and (`delta` < 0)) or ((`change_type` = _utf8mb4'REFUND') and (`actor_id` is not null) and (`delta` > 0)) or ((`change_type` = _utf8mb4'RELEASE') and (`delta` > 0)))))),
      CONSTRAINT `stock_log_chk_1` CHECK (((`before_qty` >= 0) and (`after_qty` >= 0) and ((`before_qty` + `delta`) = `after_qty`)))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `payment_record` (
      `group_id` bigint unsigned NOT NULL,
      `paid_amount` decimal(26,2) NOT NULL,
      `paid_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (`group_id`),
      CONSTRAINT `payment_record_ibfk_1` FOREIGN KEY (`group_id`) REFERENCES `checkout_group` (`group_id`),
      CONSTRAINT `payment_record_chk_1` CHECK ((`paid_amount` >= 0))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `shipment` (
      `order_id` bigint unsigned NOT NULL,
      `tracking_no` varchar(64) NOT NULL,
      `shipped_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (`order_id`),
      CONSTRAINT `shipment_ibfk_1` FOREIGN KEY (`order_id`) REFERENCES `sales_order` (`order_id`),
      CONSTRAINT `shipment_chk_1` CHECK ((char_length(trim(`tracking_no`)) between 1 and 64))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE `order_status_log` (
      `event_id` bigint unsigned NOT NULL AUTO_INCREMENT,
      `order_id` bigint unsigned NOT NULL,
      `actor_id` int unsigned DEFAULT NULL,
      `from_status` varchar(16) DEFAULT NULL,
      `to_status` varchar(16) NOT NULL,
      `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      PRIMARY KEY (`event_id`),
      UNIQUE KEY `uq_order_transition` (`order_id`,`to_status`),
      KEY `actor_id` (`actor_id`),
      KEY `ix_order_events` (`order_id`,`event_id`),
      CONSTRAINT `order_status_log_ibfk_1` FOREIGN KEY (`order_id`) REFERENCES `sales_order` (`order_id`),
      CONSTRAINT `order_status_log_ibfk_2` FOREIGN KEY (`actor_id`) REFERENCES `user_account` (`user_id`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE admin_action_log (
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

    CREATE TABLE shop_return_address (
        shop_id INT UNSIGNED PRIMARY KEY,
        recipient VARCHAR(40) NOT NULL,
        phone VARCHAR(24) NOT NULL,
        location VARCHAR(220) NOT NULL,
        updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        CONSTRAINT fk_return_address_shop FOREIGN KEY (shop_id) REFERENCES shop(shop_id),
        CONSTRAINT ck_shop_address CHECK (CHAR_LENGTH(TRIM(recipient))>0 AND CHAR_LENGTH(TRIM(location))>0
            AND CHAR_LENGTH(TRIM(phone)) BETWEEN 7 AND 24)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE order_return (
        return_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        order_id BIGINT UNSIGNED NOT NULL,
        request_id BINARY(16) NOT NULL,
        reason VARCHAR(200) NOT NULL,
        refund_amount DECIMAL(26,2) NOT NULL,
        status ENUM('REQUESTED','AWAITING_RETURN','IN_TRANSIT','REFUNDED','REJECTED','INSPECTION_FAILED','WITHDRAWN','WAIT_ADDRESS','RECEIVED','EXPIRED','AUTO_REFUNDED')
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
        deadline_at DATETIME(6),
        received_at DATETIME(6),
        auto_refunded_at DATETIME(6),
        KEY ix_return_due(status,deadline_at,return_id),
        UNIQUE KEY uq_return_active(active_order),
        UNIQUE KEY uq_return_request(order_id,request_id),
        KEY ix_return_history(order_id,return_id),
        KEY ix_return_status(status,return_id),
        CONSTRAINT fk_return_shipment FOREIGN KEY (order_id) REFERENCES shipment(order_id),
        FOREIGN KEY (reviewed_by) REFERENCES user_account(user_id),
        FOREIGN KEY (inspected_by) REFERENCES user_account(user_id),
        CONSTRAINT ck_return_request CHECK (refund_amount>=0 AND CHAR_LENGTH(TRIM(reason))>0),
        CONSTRAINT ck_return_review_v12 CHECK (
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
        CONSTRAINT ck_return_delivery_v12 CHECK (
            (status='WITHDRAWN')=(withdrawn_at IS NOT NULL)
            AND (status IN ('IN_TRANSIT','RECEIVED','REFUNDED','INSPECTION_FAILED') OR (status='AUTO_REFUNDED' AND received_at IS NOT NULL))=(sent_at IS NOT NULL)
            AND (sent_at IS NULL)=(carrier IS NULL) AND (sent_at IS NULL)=(tracking_no IS NULL)
            AND (sent_at IS NULL OR (CHAR_LENGTH(TRIM(carrier))>0 AND CHAR_LENGTH(TRIM(tracking_no))>0))
        ),
        CONSTRAINT ck_return_timeout CHECK (
            (status='AUTO_REFUNDED')=(auto_refunded_at IS NOT NULL)
            AND (status<>'RECEIVED' OR received_at IS NOT NULL)
            AND (received_at IS NULL OR (sent_at IS NOT NULL AND status IN ('RECEIVED','REFUNDED','INSPECTION_FAILED','AUTO_REFUNDED')))
            AND (status<>'AUTO_REFUNDED' OR (received_at IS NULL)=(return_address IS NULL))
            AND (status NOT IN ('WAIT_ADDRESS','RECEIVED') OR deadline_at IS NOT NULL)
        ),
        CONSTRAINT ck_return_inspection CHECK (
            (status IN ('REFUNDED','INSPECTION_FAILED'))=(inspected_at IS NOT NULL)
            AND (inspected_at IS NULL)=(inspected_by IS NULL)
            AND (inspected_at IS NOT NULL OR inspection_note IS NULL)
            AND (status<>'INSPECTION_FAILED' OR (inspection_note IS NOT NULL AND CHAR_LENGTH(TRIM(inspection_note))>0))
        )
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

    CREATE TABLE after_sale_dispute (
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
        opened_by_role ENUM('CUSTOMER','MERCHANT') NOT NULL DEFAULT 'CUSTOMER',
        proof_request VARCHAR(300),
        requested_by INT UNSIGNED,
        proof_deadline DATETIME(6),
        buyer_proof VARCHAR(500),
        merchant_proof VARCHAR(500),
        CONSTRAINT fk_dispute_requester FOREIGN KEY (requested_by) REFERENCES user_account(user_id),
        CONSTRAINT ck_dispute_proof CHECK (
            (opened_by_role='CUSTOMER' OR kind='INSPECTION')
            AND (proof_request IS NULL)=(requested_by IS NULL)
            AND (proof_request IS NULL)=(proof_deadline IS NULL)
            AND (proof_request IS NOT NULL OR (buyer_proof IS NULL AND merchant_proof IS NULL))
        ),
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

    CREATE TABLE support_conversation (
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

    CREATE TABLE support_message (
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

    CREATE SQL SECURITY INVOKER VIEW v_refund_settlement AS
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

    CREATE SQL SECURITY INVOKER VIEW v_active_product AS
    SELECT p.product_id,p.product_name,p.category_id,c.category_name,p.unit_price,p.stock_qty,s.shop_id,s.shop_name,
           p.edit_version,p.image_data IS NOT NULL AS has_image
    FROM product p JOIN category c ON c.category_id=p.category_id JOIN shop s ON s.shop_id=p.shop_id
    WHERE p.is_active=1 AND p.blocked=0 AND s.enabled=1;

    CREATE SQL SECURITY INVOKER VIEW v_order_detail AS
    SELECT o.order_id,o.user_id,o.created_at,i.product_id,i.product_name,
           i.quantity,i.sale_price,i.quantity*i.sale_price AS order_amount,o.shop_id,o.shop_name,
           o.group_id,i.name_source,g.source,g.recipient,g.phone,g.location
    FROM sales_order o JOIN order_item i ON i.order_id=o.order_id
    JOIN checkout_group g ON g.group_id=o.group_id;

    -- 仅导入公开的教学样例。店铺创建、期初库存和旧单状态按本次初始化时间登记。
    BEGIN
        DECLARE EXIT HANDLER FOR SQLEXCEPTION
        BEGIN
            ROLLBACK;
            RESIGNAL;
        END;
        START TRANSACTION;

        INSERT INTO `user_account` (`user_id`, `login_name`, `password_hash`, `role_code`) VALUES
            (1,'buyer_lin','pbkdf2_sha256$600000$ZTuHazijfaVu3Dv+bf8Kcw==$i3U52HHs+EvOTnQuzg+bxw1rq2bJ1Jd8QetDsnKrCXs=','customer'),
            (2,'buyer_zhou','pbkdf2_sha256$600000$ZkNhsgofFXKEHXTQpL35tQ==$8PTJdu7TjWamK+VTGFVJkztirhtVhoZaJddCksZ7rAs=','customer'),
            (3,'shop_admin','pbkdf2_sha256$600000$psvavk3fyT6eN2UEUoodBg==$oytVj9t+pTLYnXIrAP7XVIB1meFFXmRKH4C0+Ps9PpE=','admin'),
            (4,'shop_owner','pbkdf2_sha256$600000$Ar/SpQjzrUFVSGwAKCaTrg==$HJZg5bWDUIJGB4Mdii3YmymD+lkeeGCbVYxWnkFC2qE=','customer');

        INSERT INTO `role` (`role_code`, `role_name`) VALUES
            ('admin','平台管理员'),
            ('customer','顾客'),
            ('merchant','商家');

        INSERT INTO `user_role` (`user_id`, `role_code`) VALUES
            (3,'admin'),
            (1,'customer'),
            (2,'customer'),
            (4,'customer'),
            (4,'merchant');

        INSERT INTO `category` (`category_id`, `category_name`) VALUES
            (30,'数码配件'),
            (20,'文具用品'),
            (10,'日用百货');

        INSERT INTO `shop` (`shop_id`, `owner_id`, `shop_name`, `introduction`, `enabled`, `created_at`) VALUES
            (1,4,'日用小铺','日用百货、文具和数码配件',1,CURRENT_TIMESTAMP(6));

        INSERT INTO `product` (`product_id`, `category_id`, `product_name`, `unit_price`, `stock_qty`, `is_active`, `shop_id`, `blocked`, `edit_version`, `image_data`) VALUES
            (1001,10,'晴雨折叠伞',49.90,3,1,1,0,0,NULL),
            (1002,10,'陶瓷马克杯',29.90,0,1,1,0,0,NULL),
            (1003,20,'原木笔记本',12.50,1,1,1,0,0,NULL),
            (1004,20,'黑色中性笔',3.50,60,1,1,0,0,NULL),
            (1005,20,'桌面收纳盒',19.80,12,1,1,0,0,NULL),
            (1006,10,'棉布手提袋',18.50,6,0,1,0,0,NULL),
            (1007,30,'USB 阅读灯',35.00,9,1,1,0,0,NULL),
            (1008,30,'编织充电线',16.90,15,1,1,0,0,NULL);

        INSERT INTO `checkout_group` (`group_id`, `user_id`, `request_id`, `source`, `address_id`, `revision`, `recipient`, `phone`, `location`, `created_at`, `pay_status`, `expires_at`) VALUES
            (1,1,0xAB000001000040008000000000005001,'LEGACY',NULL,NULL,NULL,NULL,NULL,'2026-12-01 09:00:00.000000','LEGACY',NULL),
            (2,2,0xAB000002000040008000000000005002,'LEGACY',NULL,NULL,NULL,NULL,NULL,'2026-12-02 14:30:00.000000','LEGACY',NULL),
            (3,1,0xAB000003000040008000000000005003,'LEGACY',NULL,NULL,NULL,NULL,NULL,'2026-12-03 16:05:00.000000','LEGACY',NULL);

        INSERT INTO `sales_order` (`order_id`, `user_id`, `request_id`, `created_at`, `shop_id`, `group_id`, `shop_name`, `order_status`) VALUES
            (5001,1,0xAB000001000040008000000000005001,'2026-12-01 09:00:00.000000',1,1,'日用小铺','LEGACY'),
            (5002,2,0xAB000002000040008000000000005002,'2026-12-02 14:30:00.000000',1,2,'日用小铺','LEGACY'),
            (5003,1,0xAB000003000040008000000000005003,'2026-12-03 16:05:00.000000',1,3,'日用小铺','LEGACY');

        INSERT INTO `order_item` (`order_id`, `product_id`, `quantity`, `sale_price`, `product_name`, `name_source`) VALUES
            (5001,1001,2,39.90,'晴雨折叠伞','BACKFILL'),
            (5002,1006,1,18.50,'棉布手提袋','BACKFILL'),
            (5003,1003,2,12.50,'原木笔记本','BACKFILL');

        INSERT INTO `stock_log` (`log_id`, `shop_id`, `product_id`, `actor_id`, `change_type`, `before_qty`, `delta`, `after_qty`, `reason`, `order_id`, `request_id`, `created_at`) VALUES
            (1,1,1001,NULL,'OPENING',0,3,3,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (2,1,1002,NULL,'OPENING',0,0,0,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (3,1,1003,NULL,'OPENING',0,1,1,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (4,1,1004,NULL,'OPENING',0,60,60,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (5,1,1005,NULL,'OPENING',0,12,12,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (6,1,1006,NULL,'OPENING',0,6,6,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (7,1,1007,NULL,'OPENING',0,9,9,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6)),
            (8,1,1008,NULL,'OPENING',0,15,15,'升级时库存余额',NULL,NULL,CURRENT_TIMESTAMP(6));

        INSERT INTO `order_status_log` (`event_id`, `order_id`, `actor_id`, `from_status`, `to_status`, `created_at`) VALUES
            (1,5001,NULL,NULL,'LEGACY',CURRENT_TIMESTAMP(6)),
            (2,5002,NULL,NULL,'LEGACY',CURRENT_TIMESTAMP(6)),
            (3,5003,NULL,NULL,'LEGACY',CURRENT_TIMESTAMP(6));

        COMMIT;
    END;

    SELECT 'INITIALIZED' AS init_status, (SELECT COUNT(*) FROM product) AS products,
           (SELECT COUNT(*) FROM sales_order) AS orders_total;
END$$
DELIMITER ;
CALL lab_bootstrap_shopping_v14();
DROP PROCEDURE lab_bootstrap_shopping_v14;
