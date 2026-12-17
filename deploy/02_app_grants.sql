-- 官方镜像初始化时给应用用户授予了库级权限。建表后仅保留本地演示所需的读写权限。
REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'gougo'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON shopping_lab.* TO 'gougo'@'%';
