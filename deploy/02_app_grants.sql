-- 仅用于专属应用账号。已有卷先备份授权、停写并确认账号和主机。
REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'gougo'@'%';
-- MySQL 8.4 对只追加表的 FOR UPDATE 另需锁权限，避免授予更新或删除原记录的能力。
GRANT SELECT, LOCK TABLES ON shopping_lab.* TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.stock_log TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.user_account TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.user_role TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.category TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.order_item TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.payment_record TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.shipment TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.order_status_log TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.admin_action_log TO 'gougo'@'%';
GRANT INSERT ON shopping_lab.support_message TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.product TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.shop TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.shop_application TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.order_refund TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.order_return TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.shop_return_address TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.after_sale_dispute TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.checkout_group TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.sales_order TO 'gougo'@'%';
GRANT INSERT, UPDATE ON shopping_lab.support_conversation TO 'gougo'@'%';
GRANT INSERT, UPDATE, DELETE ON shopping_lab.cart_item TO 'gougo'@'%';
GRANT INSERT, UPDATE, DELETE ON shopping_lab.user_address TO 'gougo'@'%';
