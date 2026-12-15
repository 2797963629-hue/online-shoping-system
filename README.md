# 日用小铺多商家购物系统

数据库系统综合实验，使用 Java 21、Spring Boot、Spring MVC、MyBatis、MySQL 8.4 和 DataGrip。当前版本支持商家入驻、商品图管理、库存流水、购物车、地址簿、按店拆单、模拟付款、分店履约、整单退货退款、平台介入、按店销售统计和商品监管。

[商品目录](http://127.0.0.1:8080/shop.html) · [代码导航](docs/design/code-structure.md) · [本机运行与验证](docs/guides/local-development.md) · [交易设计及双店演示](docs/design/transactions.md) · [多商家开发方案](docs/development/多商家平台升级开发方案.docx)

## 目录导航

| 路径 | 内容 |
| --- | --- |
| `pom.xml`、`start.ps1` | Maven 工程入口与 PowerShell 启动脚本 |
| `src/main/java/cn/edu/shoppinglab` | Spring Boot 启动类及业务代码 |
| `src/main/resources` | 应用配置、MyBatis 映射与静态页面 |
| [database](database/README.md) | MySQL 初始化、版本迁移和只读核验 |
| [tests](tests/README.md) | 集成测试和统一运行入口 |
| `docs` | 设计、使用指南和开发记录 |
| `实验材料` | 本地课程要求、实验报告、截图和答辩材料，不上传 Git |

## 启动应用

1. 已完成 11 的实验库暂停写入并备份后运行 [12 平台裁决与时限](database/migrations/12_arbitration.sql)，补齐店铺退货地址表和视图权限。新实例运行 [整库脚本](database/init/shopping_lab_full.sql)。旧库先按[数据库说明](database/README.md)备份、升级并核对权限。
2. 在 DataGrip 中运行 [当前库核验](database/verification/verify_current_schema.sql)，确认表、视图和履约字段数量分别为 21、3、3，十项异常数均为 0。
3. 用 IntelliJ IDEA 打开仓库根目录的 [pom.xml](pom.xml)，选择 JDK 21。配置 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD` 后运行 `ShoppingLabApplication`。默认连接本机 MySQL 3306，其他地址可设置 `SHOP_DB_URL`。
4. 也可以在仓库根目录用 PowerShell 启动，按提示输入数据库账号和密码。服务启动后访问 [商品目录](http://127.0.0.1:8080/shop.html)。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
```

## 三个入口

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。

| 角色 | 入口 | 验收操作 |
| --- | --- | --- |
| 顾客 buyer_lin、buyer_zhou 或新注册账号 | [个人信息](http://127.0.0.1:8080/profile.html) | 申请开店、刷新进度、重新申请。按订单号查询本人订单。 |
| 平台管理员 shop_admin | [平台后台](http://127.0.0.1:8080/admin.html) | 审批入驻、管理店铺、按店或全站监管商品、维护分类和查看操作日志。 |
| 演示店主 shop_owner 或新获批顾客 | [商家工作台](http://127.0.0.1:8080/merchant.html) | 维护本店商品、调整库存、查本店订单和审核退款，点“切换到顾客端”到其他店购物。 |

## 第五轮 · 售后与统计

[操作与验收指南](docs/development/after-sales.md) · [我的订单](http://127.0.0.1:8080/orders.html) · [店铺设置](http://127.0.0.1:8080/merchant.html#settings) · [退货验收](http://127.0.0.1:8080/merchant.html#returns) · [平台介入](http://127.0.0.1:8080/admin.html#disputes) · [销售统计](http://127.0.0.1:8080/admin.html#statistics)

未发货可申请直接退款。已发货或已完成订单先寄回，店主验收合格后整单退款并回补库存。商家拒绝后顾客可申请平台介入。管理员可以要求双方补充举证，裁定支持退货后系统自动提供商家预设的地址。退款沿用本地模拟，统计以店铺订单为单位。

## 平台监管与开发计划

[第四轮补充操作指南及后续范围](docs/development/admin-moderation.md) · [店铺管理](http://127.0.0.1:8080/admin.html#shops) · [商品监管](http://127.0.0.1:8080/admin.html#products) · [操作日志](http://127.0.0.1:8080/admin.html#logs)

售后按单店整单处理。后续计划以本轮修订为准，原始 Word 方案保留用于查阅。

## 集成测试

先将独立测试库连接到测试服务。下面以应用端口 8081 为例，脚本会写入演示数据。详见[测试指南](tests/README.md)。

```powershell
python tests/run_tests.py --port 8081
```

[历史验收结果](docs/development/test-history.md) · [回退说明](docs/guides/rollback.md)
