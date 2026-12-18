-- MySQL 8.4。完成 13 后停写、备份并整文件运行。只补缺失列，已有商品及说明保留。
USE shopping_lab;
SET NAMES utf8mb4;

DROP PROCEDURE IF EXISTS lab_upgrade_product_details_v14;
DELIMITER $$
CREATE PROCEDURE lab_upgrade_product_details_v14()
SQL SECURITY INVOKER
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema=DATABASE() AND table_name='product'
                 AND column_name IN ('description','specifications')
                 AND (is_nullable<>'YES' OR data_type<>'varchar' OR character_set_name<>'utf8mb4'
                      OR character_maximum_length<>IF(column_name='description',2000,500))) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Unexpected product detail column definition';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema=DATABASE() AND table_name='product' AND column_name='description') THEN
        ALTER TABLE product ADD COLUMN description VARCHAR(2000) NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema=DATABASE() AND table_name='product' AND column_name='specifications') THEN
        ALTER TABLE product ADD COLUMN specifications VARCHAR(500) NULL;
    END IF;
END$$
DELIMITER ;
CALL lab_upgrade_product_details_v14();
DROP PROCEDURE lab_upgrade_product_details_v14;
