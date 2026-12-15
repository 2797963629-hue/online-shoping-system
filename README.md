# 日用小铺多商家购物系统

数据库系统综合实验，使用 Java 21、Spring Boot、Spring MVC、MyBatis、MySQL 8.4 和 DataGrip。当前版本支持商家入驻、商品图管理、库存流水、购物车、地址簿、按店拆单、模拟付款、分店履约、整单退款和平台监管。

[商品目录](http://127.0.0.1:8080/shop.html) · [代码导航](docs/design/code-structure.md) · [本机运行与验证](docs/guides/local-development.md) · [交易设计及双店演示](docs/design/transactions.md) · [多商家开发方案](docs/development/多商家平台升级开发方案.docx)

## 目录导航

| 路径 | 内容 |
| --- | --- |
| `pom.xml`、`start.ps1` | Maven 工程入口与 PowerShell 启动脚本 |
| `src/main/java/cn/edu/shoppinglab` | Spring Boot 启动类及业务代码 |
| `src/main/resources` | 应用配置、MyBatis 映射与静态页面 |
| `docs` | 设计、使用指南和开发记录 |
| `实验材料` | 本地课程要求、实验报告、截图和答辩材料，不上传 Git |

## 本机升级与启动

1. 在 IDEA 停止旧服务。用 DataGrip 确认目标为 `shopping_lab`，备份表结构、数据及视图，记下商品数、订单数、库存和退款金额。首次演练可使用独立 MySQL 实例。脚本通过 `USE shopping_lab` 选库。
2. 已完成第三轮的实验库只需整文件执行 [09_fulfillment.sql](<第三阶段 数据库实施/09_fulfillment.sql>)。尚未完成第三轮时，先按顺序补齐缺少的 [05 退款](<第三阶段 数据库实施/05_refunds.sql>)、[06 多店](<第三阶段 数据库实施/06_multi_shop.sql>)、[07 库存](<第三阶段 数据库实施/07_inventory.sql>)、[08 跨店结算](<第三阶段 数据库实施/08_checkout.sql>)，再执行 09。空实例按 01、02、05、06、07、08、09 顺序执行。03、04 的原始验收放在 02 后、05 前。升级后不要用旧脚本覆盖新视图。
   - 09 的首尾结果中，订单数、订单明细总额、退款总额、库存合计应保持一致。`invalid_payments`、`invalid_orders`、`stock_mismatches` 均应为 0。旧单不进入待付款，不会重新扣减或回补库存。
   - 08 的首尾结果中，订单数、明细总额、退款总额应分别相等。最后一行的 `invalid_orders`、`orphan_groups`、`stock_mismatches` 均应为 0。对账异常时保持停写，参见[回退说明](docs/guides/rollback.md)。
3. 如果执行了 06，检查其最后一行结果，`shop_mismatches` 应为 0。核对迁移前后账目，旧商品和订单归入“日用小铺”。06 会创建独立演示店主 `shop_owner`。如已存在同名普通顾客，脚本会中止，请在本地副本中将 06 里所有 `shop_owner` 替换为未占用的登录名再运行。
4. 用 IDEA 以 Maven 工程打开 仓库根目录的 [pom.xml](pom.xml)，设置 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD`，运行 `ShoppingLabApplication`。也可在该目录用 PowerShell 运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`，按提示填写 MySQL 凭据。
5. 应用账号需能读取业务表与两个视图。stock_log、user_account、user_role、category、shop、order_item、payment_record、shipment、order_status_log 需要 INSERT，product、shop_application、order_refund、checkout_group、sales_order 需要 INSERT 和 UPDATE，shop 还需 UPDATE，cart_item 和 user_address 需要 INSERT、UPDATE 和 DELETE。若原账号已有库级增改权限，注意补齐新表的读取及两张表的删除权限。迁移请用具备建表、修改表、创建及删除例程、执行例程和重建视图权限的账号。

## 三个入口

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。

| 角色 | 入口 | 验收操作 |
| --- | --- | --- |
| 顾客 buyer_lin、buyer_zhou 或新注册账号 | [个人信息](http://127.0.0.1:8080/profile.html) | 申请开店、刷新进度、重新申请。按订单号查询本人订单。 |
| 平台管理员 shop_admin | [平台后台](http://127.0.0.1:8080/admin.html) | 同意开店或填写拒绝原因，管理营业状态、监管下架及全站分类。 |
| 演示店主 shop_owner 或新获批顾客 | [商家工作台](http://127.0.0.1:8080/merchant.html) | 维护本店商品、调整库存、查本店订单和审核退款，点“切换到顾客端”到其他店购物。 |

## 可复现的测试

以下命令从仓库根目录运行。示例端口为 8080，请替换成连接独立测试库的应用端口。脚本会新增演示数据，要求样例账号、默认店铺和初始分类可用。

```powershell
python "第五阶段 数据库应用系统设计/verify_fulfillment.py" --port 8080
python "第五阶段 数据库应用系统设计/verify_checkout.py" --port 8080
python "第五阶段 数据库应用系统设计/verify_inventory.py" --port 8080
python ".\第五阶段 数据库应用系统设计\verify_multi_shop.py" --port 8080
python ".\第五阶段 数据库应用系统设计\verify_last_item.py" --port 8080
```

[历史验收结果](docs/development/test-history.md) · [回退说明](docs/guides/rollback.md)
