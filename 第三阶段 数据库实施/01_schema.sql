-- 01  建库、五张表、索引和视图（MySQL 8.4）
-- 在专用实验库运行。重跑保留表数据，按本文件重建两个视图定义。
CREATE DATABASE IF NOT EXISTS shopping_lab
  CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
USE shopping_lab;
SET NAMES utf8mb4;
SET SESSION time_zone = '+08:00';

CREATE TABLE IF NOT EXISTS user_account (
    user_id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    login_name VARCHAR(64) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role_code VARCHAR(10) NOT NULL,
    PRIMARY KEY (user_id),
    UNIQUE KEY uq_account_login (login_name),
    CONSTRAINT ck_account_login CHECK (CHAR_LENGTH(TRIM(login_name)) > 0),
    CONSTRAINT ck_account_role CHECK (CAST(role_code AS BINARY) IN ('customer', 'admin'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS category (
    category_id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    category_name VARCHAR(80) NOT NULL,
    PRIMARY KEY (category_id),
    UNIQUE KEY uq_category_name (category_name),
    CONSTRAINT ck_category_name CHECK (CHAR_LENGTH(TRIM(category_name)) > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS product (
    product_id INT UNSIGNED NOT NULL AUTO_INCREMENT,
    category_id INT UNSIGNED NOT NULL,
    product_name VARCHAR(120) NOT NULL,
    unit_price DECIMAL(12,2) NOT NULL,
    stock_qty INT NOT NULL DEFAULT 0,
    is_active TINYINT NOT NULL DEFAULT 0,
    PRIMARY KEY (product_id),
    KEY ix_product_category_active (category_id, is_active),
    CONSTRAINT fk_product_category FOREIGN KEY (category_id)
      REFERENCES category (category_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT ck_product_name CHECK (CHAR_LENGTH(TRIM(product_name)) > 0),
    CONSTRAINT ck_product_price CHECK (unit_price >= 0),
    CONSTRAINT ck_product_stock CHECK (stock_qty >= 0),
    CONSTRAINT ck_product_active CHECK (is_active IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS sales_order (
    order_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    user_id INT UNSIGNED NOT NULL,
    request_id BINARY(16) NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (order_id),
    UNIQUE KEY uq_order_request (user_id, request_id),
    KEY ix_order_user_time (user_id, created_at DESC, order_id DESC),
    CONSTRAINT fk_order_user FOREIGN KEY (user_id)
      REFERENCES user_account (user_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS order_item (
    order_id BIGINT UNSIGNED NOT NULL,
    product_id INT UNSIGNED NOT NULL,
    quantity INT NOT NULL,
    sale_price DECIMAL(12,2) NOT NULL,
    PRIMARY KEY (order_id),
    KEY ix_item_product (product_id),
    CONSTRAINT fk_item_order FOREIGN KEY (order_id)
      REFERENCES sales_order (order_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT fk_item_product FOREIGN KEY (product_id)
      REFERENCES product (product_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT ck_item_quantity CHECK (quantity > 0),
    CONSTRAINT ck_item_price CHECK (sale_price >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_active_product AS
SELECT p.product_id, p.product_name, p.category_id, c.category_name,
       p.unit_price, p.stock_qty
FROM product AS p
JOIN category AS c ON c.category_id = p.category_id
WHERE p.is_active = 1;

CREATE OR REPLACE SQL SECURITY INVOKER VIEW v_order_detail AS
SELECT o.order_id, o.user_id, o.created_at, p.product_id, p.product_name,
       i.quantity, i.sale_price, i.quantity * i.sale_price AS order_amount
FROM sales_order AS o
JOIN order_item AS i ON i.order_id = o.order_id
JOIN product AS p ON p.product_id = i.product_id;
