# 日用小铺多商家购物系统

数据库系统综合实验，使用 Java 21、Spring Boot、Spring MVC、MyBatis、MySQL 8.4 和 DataGrip。当前版本支持商家入驻、商品图管理、库存流水、购物车、地址簿、按店拆单、整单退款和平台监管。

## 本机升级与启动

1. 在 IDEA 停止旧服务。用 DataGrip 确认目标为 `shopping_lab`，备份表结构、数据及视图，记下商品数、订单数、库存和退款金额。首次演练可使用独立 MySQL 实例。脚本通过 `USE shopping_lab` 选库。
2. 已完成第二轮的库只需整文件执行 [08_checkout.sql](<第三阶段 数据库实施/08_checkout.sql>)。若尚未完成第二轮，先补齐缺少的 [05 退款](<第三阶段 数据库实施/05_refunds.sql>)、[06 多店](<第三阶段 数据库实施/06_multi_shop.sql>)、[07 库存](<第三阶段 数据库实施/07_inventory.sql>)，再执行 08。空实例按 01、02、05、06、07、08 顺序执行。03、04 的原始验收放在 02 后、05 前。升级后不要用旧脚本覆盖新视图。
   - 08 的首尾结果中，订单数、明细总额、退款总额应分别相等。最后一行的 `invalid_orders`、`orphan_groups`、`stock_mismatches` 均应为 0。对账异常时保持停写，参见文末回退说明。
3. 如果执行了 06，检查其最后一行结果，`shop_mismatches` 应为 0。核对迁移前后账目，旧商品和订单归入“日用小铺”。06 会创建独立演示店主 `shop_owner`。如已存在同名普通顾客，脚本会中止，请在本地副本中将 06 里所有 `shop_owner` 替换为未占用的登录名再运行。
4. 用 IDEA 以 Maven 工程打开 [第四阶段 数据访问](<第四阶段 数据访问/README.md>)，设置 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD`，运行 `ShoppingLabApplication`。也可在该目录用 PowerShell 运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`，按提示填写 MySQL 凭据。
5. 应用账号需能读取业务表与两个视图。stock_log、user_account、user_role、category、shop、order_item、sales_order 需要 INSERT，product、shop_application、order_refund、checkout_group 需要 INSERT 和 UPDATE，shop 还需 UPDATE，cart_item 和 user_address 需要 INSERT、UPDATE 和 DELETE。若原账号已有库级增改权限，注意补齐新表的读取及两张表的删除权限。迁移请用具备建表、修改表、创建及删除例程、执行例程和重建视图权限的账号。

## 三个入口

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。

| 角色 | 入口 | 验收操作 |
| --- | --- | --- |
| 顾客 buyer_lin、buyer_zhou 或新注册账号 | [个人信息](http://127.0.0.1:8080/profile.html) | 申请开店、刷新进度、重新申请。按订单号查询本人订单。 |
| 平台管理员 shop_admin | [平台后台](http://127.0.0.1:8080/admin.html) | 同意开店或填写拒绝原因，管理营业状态、监管下架及全站分类。 |
| 演示店主 shop_owner 或新获批顾客 | [商家工作台](http://127.0.0.1:8080/merchant.html) | 维护本店商品、调整库存、查本店订单和审核退款，点“切换到顾客端”到其他店购物。 |

## 第三轮跨店结算

1. 登录顾客账号，在[收货地址](http://localhost:8080/addresses.html)新增地址。也可从个人信息进入，或在确认页直接新增。请使用虚构信息演示。
2. 在[商品目录](http://localhost:8080/shop.html)点“查看详情”，选择“加入购物车”。同一商品合并数量，同名但不同店铺的商品分开保存。购物车不锁库存，每种商品数量范围为 1 至 9999。
3. 在[购物车](http://localhost:8080/cart.html)勾选部分商品或全选，点击“去结算”。每次最多选 100 种。确认页按店列出单价、数量、小计和整笔总额。直接购买仍可从详情进入，两种入口都需要已保存的地址。
4. 点击“确认购买”后，本轮立即成交并扣库存。任一商品缺货、变价、下架、店铺停业，或地址版本、购物车数量发生变化，整笔不成交。成功后只移除选中行。待付款、超时取消和发货状态留到后续轮次。
5. 网络异常可点“只查询结果”。重试需要明确点击“重新提交购买”。原标签页刷新保留请求号。如果未查到结果，暂不购买只会清除本地记录，无法撤回已发出的请求。关闭标签页或重试前可到[我的订单](http://localhost:8080/orders.html)核对。
6. 订单号定位一张店铺订单，点击结算组可查看同一次购买的所有订单。顾客按店申请整单退款。商家从“退款审核”进入本店订单明细，批准后逐行退回库存，不影响同组其他店铺。

### 数据设计及接口

```mermaid
erDiagram
    user_account ||--o{ user_address : maintains
    user_account ||--o{ cart_item : selects
    product ||--o{ cart_item : appears_in
    user_account ||--o{ checkout_group : submits
    checkout_group ||--|{ sales_order : splits
    shop ||--o{ sales_order : receives
    sales_order ||--|{ order_item : contains
    product ||--o{ order_item : sold
    sales_order ||--o| order_refund : refunds
    product ||--o{ stock_log : changes
```

| 关系模式 | 约束、索引与设计依据 |
| --- | --- |
| cart_item(user_id, product_id, quantity) | 前两列组成主键，数量依赖于完整主键。按顾客读取购物车使用主键最左前缀。 |
| user_address(address_id, user_id, recipient, phone, location, revision) | 地址号是主键，按顾客和地址号建索引。修改或删除必须同时匹配本人和版本。 |
| checkout_group(group_id, user_id, request_id, source, address_id, revision, recipient, phone, location, created_at) | 组号为主键，顾客与请求号组合唯一。收货快照有意独立保存，原地址删除不会级联影响历史交易。 |
| sales_order(order_id, group_id, shop_id, shop_name, user_id, request_id, created_at) | 订单号为主键，组号与店铺号唯一。保留原顾客、请求号和时间供历史接口与索引使用，写入时由同一结算组复制，升级后检查归属一致性。 |
| order_item(order_id, product_id, product_name, name_source, quantity, sale_price) | 订单号和商品号组成主键。成交价、数量和成交时名称依赖整行，金额由数量乘成交价得到。旧名称按迁移时商品名补录，标为 BACKFILL。 |
| order_refund(refund_id, order_id, reason, refund_amount, status, …) | 主键为退款号，订单号唯一并关联店铺订单，按各行成交金额求和申请退款。 |

购物车、地址簿及成交明细的非键属性完全依赖候选键，无非键属性间的传递依赖，满足第三范式。订单头为兼容历史字段保留组级冗余，收货快照也存在有意重复。应用在同一事务写入，未将这些冗余表按严格第三范式处理。旧单各自迁移成一个 LEGACY 组，保留订单号、请求号、时间、成交价和退款记录，历史地址留空。

- 直接购买沿用 `POST /api/orders`，新增必填 `addressId` 和地址版本 `revision`。购物车使用 `POST /api/checkouts`，提交 `requestId`、`expectedUserId`、`addressId`、`revision` 和 `items`，每行包括 `productId`、`quantity`、`confirmedPrice`。价格以数据库复核结果为准。
- 同一顾客的同一请求号在唯一索引上串行化。重复请求先比对购买入口、地址号及版本、商品集合、数量、成交单价。内容匹配时返回原单，内容不同返回 409。新请求在 READ COMMITTED 事务中按商品号升序锁购物车行及商品行，校验后按店写订单和流水。
- `GET /api/checkouts/{请求号}` 仅读取当前顾客的成交记录。`GET /api/me/orders?groupId=组号` 按组查询。订单列表按订单号聚合，明细在 `items` 中。视图 v_order_detail 每件商品一行，order_amount 是行金额，按店铺订单汇总需用 SUM，联查退款时不要重复累加退款金额。

## 第一轮交付与数据设计（升级前）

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

## 第二轮商品和库存

在 [商家工作台](http://localhost:8080/merchant.html) 的“本店商品”中新增或编辑商品。支持预览、替换、移除图片。单张 JPG 或 PNG 最大 2 MB，单边至多 4096 像素，至多 1200 万像素。服务端检查图片后转成白底 JPEG，最长边至多 1600 像素。图片存入商品表，随数据库一起备份。未上传图片时顾客端沿用默认配图。

- **资料冲突**。两个窗口打开同一商品的编辑框。先把单价改为 11 元并保存，再用旧窗口改成 1 元。旧窗口应提示冲突，点击“重新读取最新资料”后显示 11 元。修改资料必须提交读取时的 `editVersion`。商品名称、分类、单价和图片在同一条带版本条件的 UPDATE 中修改，库存及上下架独立处理。
- **补货重试**。填正数补货、负数盘减，原因可选。浏览器在发送前按账户、店铺和商品保存原请求。未收到确认时，在原标签页点击“重试原调整”，刷新该标签页仍可继续。关闭标签页会丢失待确认的请求号，请先到“库存流水”按商品核对，再决定是否发起新调整。
- **库存流水**。新商品从 0 开始，旧商品按升级时的存量登记期初。按商品筛选，每次最多读取 50 条。商家调整用店铺和 UUID 去重，同号不同商品、数量或原因返回 409。销售、退款按订单、商品和变动类型唯一。修改库存前锁定本店商品行，库存变更与流水、对应的订单或退款共用事务。直接在 DataGrip 改库存不会产生业务流水。

在 DataGrip 核对库存时，以下查询应返回空集。

```sql
SELECT p.product_id, p.stock_qty, COALESCE(SUM(l.delta), 0) AS ledger_qty
FROM shopping_lab.product p LEFT JOIN shopping_lab.stock_log l ON p.product_id=l.product_id
GROUP BY p.product_id, p.stock_qty
HAVING p.stock_qty <> ledger_qty;
```

## 可复现的测试

以下命令从仓库根目录运行。示例端口为 8080，请替换成连接独立测试库的应用端口。脚本会新增演示数据，要求样例账号、默认店铺和初始分类可用。

```powershell
python "第五阶段 数据库应用系统设计/verify_checkout.py" --port 8080
python "第五阶段 数据库应用系统设计/verify_inventory.py" --port 8080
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

第二轮在隔离的 MySQL 8.4 实例中执行 07 两次，原 8 件商品对账差异为 0。Edge 双窗口验证旧版编辑返回 409。服务器入账后中断补货响应，在原标签页刷新并重试，库存只增加 5 件，手动流水仅 1 条。接口测试覆盖图片读写、重复补货、越界拒绝和库存 0 → 5 → 3 → 5 → 4 的补货、销售、退款、盘减全过程。在测试库临时模拟流水插入失败，补货和购买均回滚，库存与订单数未改变。

### 第三轮测试记录

在隔离的 MySQL 8.4 实例、打包后的 Spring Boot 和 Edge 上验证。接口脚本会增加样例数据，故障注入只在临时库进行。

| 验收场景 | 实测结果 |
| --- | --- |
| 带待审退款的旧库连续两次执行 08 | 3 笔订单、成交 123.30 元、退款申请 79.80 元均保留。新增跨店交易后重跑 08，三项异常计数仍为 0。 |
| 并发提交同一笔跨店结算 | 2 × 12.50 与 3 × 3.50 共 35.50 元，只生成两张店铺订单，未选商品留在购物车。 |
| 同店多商品退款 | 两行合成一单共 18.50 元，重复同意只回补一次。 |
| 缺货、改价和第二家店明细插入故障 | 整笔回滚。通过临时触发器使第二家店写入失败，确认购物车、库存均不变，查不到残留订单或结算组。 |
| 两名顾客按相反顺序抢购跨店商品 | 仅一方获得最后一件并生成两张子单，另一方未扣库存且购物车完整。 |
| 隐私和快照 | 其他顾客不能读订单或改地址。原地址删除、商品改名改价及下架后，成交资料不变。 |
| 浏览器断网 | 丢弃服务器已成交的响应后刷新，只读查询找回两张原单。请求未发出时查询返回 404，主动重试沿用原请求号。 |

## 回退

### 第三轮回退

MySQL 的 DDL 会隐式提交。停写并保留故障库，记录失败步骤。若正式回退，在独立实例恢复 08 之前的完整备份，用第二轮提交 `803cefe` 的应用核对订单、明细、退款、库存和在售视图后切换。若已有新交易，先保留并核对增量。多行订单无法无损写回旧版单行表，不要直接删除新增字段或用旧脚本覆盖现库。

### 第二轮回退

第二轮升级失败时停止写入，检查报错并在修复后重跑 07。若需退回第一轮，在独立实例恢复 07 之前的完整备份，使用提交 `8130d60` 的服务复核后切回。保留升级后产生的新交易、图片和流水副本并先核对增量。若重跑 06，须随后重跑 07 更新在售视图。

### 第一轮回退

MySQL 结构变更会自动提交。迁移异常时先保持停写，记录失败步骤。修正后可重跑 06。需要回退时，在独立实例用升级前备份恢复同名库，核对用户、订单、明细、退款和库存，使用基线提交 `5b1f1f7` 的应用连接恢复实例验证后再切换。升级后若已有新增交易，先保留现库完整副本并核对增量，避免用旧备份覆盖新订单。
