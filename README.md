# 日用小铺多商家购物系统

数据库系统综合实验，使用 Java 21、Spring Boot、Spring MVC、MyBatis、MySQL 8.4 和 DataGrip。第一轮在单品购买、注册和整单退款的基础上增加商家入驻、三方权限、订单查询和平台监管。

## 本机升级与启动

1. 在 IDEA 停止旧服务。用 DataGrip 确认目标为 `shopping_lab`，备份表结构、数据及视图，记下商品数、订单数、库存和退款金额。首次演练可使用独立 MySQL 实例。脚本通过 `USE shopping_lab` 选库。
2. 已有退款表的实验库只需整文件执行 [06_multi_shop.sql](<第三阶段 数据库实施/06_multi_shop.sql>)。缺少退款表先执行 [05_refunds.sql](<第三阶段 数据库实施/05_refunds.sql>)。空实例按 01、02、05、06 的顺序执行，03 和 04 的初始数据验收应放在 02 之后、05 之前。
3. 检查 06 最后一行结果，`shop_mismatches` 应为 0。核对迁移前后账目，旧商品和订单归入“日用小铺”。06 会创建独立演示店主 `shop_owner`。如已存在同名普通顾客，脚本会中止，请在本地副本中将 06 里所有 `shop_owner` 替换为未占用的登录名再运行。
4. 用 IDEA 以 Maven 工程打开 [第四阶段 数据访问](<第四阶段 数据访问/README.md>)，设置 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD`，运行 `ShoppingLabApplication`。也可在该目录用 PowerShell 运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`，按提示填写 MySQL 凭据。
5. 应用连接账号需能读取业务表及两个视图，能插入 user_account、user_role、category、shop、order_item，能插入和更新 product、sales_order、shop_application、order_refund，并能更新 shop。迁移请用具备建表、修改表、创建及删除例程、执行例程和重建视图权限的账号。

## 三个入口

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。

| 角色 | 入口 | 验收操作 |
| --- | --- | --- |
| 顾客 buyer_lin、buyer_zhou 或新注册账号 | [个人信息](http://127.0.0.1:8080/profile.html) | 申请开店、刷新进度、重新申请。按订单号查询本人订单。 |
| 平台管理员 shop_admin | [平台后台](http://127.0.0.1:8080/admin.html) | 同意开店或填写拒绝原因，管理营业状态、监管下架及全站分类。 |
| 演示店主 shop_owner 或新获批顾客 | [商家工作台](http://127.0.0.1:8080/merchant.html) | 维护本店商品、调整库存、查本店订单和审核退款，点“切换到顾客端”到其他店购物。 |

## 第一轮交付与数据设计

顾客提交店名和简介。每人最多一笔待审申请、最多一家店。审核通过时，创建店铺、授予商家角色和登记审核结果共用一个事务。拒绝后保留原申请和原因，可再次提交。顾客和商家共享账号，服务端按会话取得角色与所属店铺。店主不能购买自营商品。暂停营业或平台下架时阻止新交易，原订单仍可查询和退款。

```mermaid
erDiagram
    user_account ||--o{ user_role : has
    role ||--o{ user_role : grants
    user_account ||--o{ shop_application : applies
    user_account ||--o| shop : owns
    shop ||--o{ product : lists
    shop ||--o{ sales_order : receives
    user_account ||--o{ sales_order : buys
    sales_order ||--|| order_item : contains
    product ||--o{ order_item : sold
    order_item ||--o| order_refund : requests
```

- `user_account.role_code` 兼容原登录资料。角色表及 `user_role(user_id, role_code)` 记录权限，复合主键防止重复授权。入驻申请按申请人和请求标识去重，生成列唯一索引限制每人的待审数量。
- `shop.owner_id` 和店名各自唯一。商品与订单按 `shop_id` 关联店铺，分别建立店铺与商品编号、店铺与成交时间的组合索引。订单上的店铺编号记录成交归属。库存调整、商品编辑、订单与退款查询均以服务端识别的店铺为限。
- 在售视图过滤平台下架商品和已暂停的店铺，订单视图保留历史交易。下单时锁定商品行并共享读取店铺状态。重复下单按顾客和原请求号返回同一成交记录。

## 可复现的测试

以下命令从仓库根目录运行。示例端口为 8080，请替换成连接独立测试库的应用端口。脚本会新增演示数据，要求样例账号、默认店铺和初始分类可用。

```powershell
python ".\第五阶段 数据库应用系统设计\verify_multi_shop.py" --port 8080
python ".\第五阶段 数据库应用系统设计\verify_last_item.py" --port 8080
```

第一轮在独立 MySQL 8.4 实例验收的结果如下。

| 用例 | 观察结果 |
| --- | --- |
| 旧库迁移、重复执行 | 初始 8 件商品、3 笔订单、1 笔待审退款均保留。增加新店铺后重跑，跨店归属错误数为 0。 |
| 申请、驳回、重申和并发同意 | 同一申请只开一家店。店主可继续作为顾客购买其他店的商品。 |
| 伪造店铺参数、操作其他店的商品、订单、退款 | 服务器仅返回本店数据，跨店写入被拒绝。 |
| 平台下架与暂停营业 | 新购买被拒绝，旧订单可退款，重复同意只恢复一次库存。 |
| 抢最后一件 | 最终版本连续 5 轮各一笔成功、一次库存不足，逐次核对库存 0、订单数 1、售出数 1。 |
| Edge 页面操作 | 新顾客开店、获批、发布 5.50 元商品，另一顾客购买后按订单号查单并申请退款。店主同意后库存从 2 恢复至 3。 |

## 回退

MySQL 结构变更会自动提交。迁移异常时先保持停写，记录失败步骤。修正后可重跑 06。需要回退时，在独立实例用升级前备份恢复同名库，核对用户、订单、明细、退款和库存，使用基线提交 `5b1f1f7` 的应用连接恢复实例验证后再切换。升级后若已有新增交易，先保留现库完整副本并核对增量，避免用旧备份覆盖新订单。
