# 日用小铺多商家购物系统

数据库系统综合实验，使用 Java 21、Spring Boot、Spring MVC、MyBatis、MySQL 8.4 和 DataGrip。当前版本支持商家入驻、商品图管理、库存流水、购物车、地址簿、按店拆单、模拟付款、分店履约、整单退款和平台监管。

## 本机升级与启动

1. 在 IDEA 停止旧服务。用 DataGrip 确认目标为 `shopping_lab`，备份表结构、数据及视图，记下商品数、订单数、库存和退款金额。首次演练可使用独立 MySQL 实例。脚本通过 `USE shopping_lab` 选库。
2. 已完成第三轮的实验库只需整文件执行 [09_fulfillment.sql](<第三阶段 数据库实施/09_fulfillment.sql>)。尚未完成第三轮时，先按顺序补齐缺少的 [05 退款](<第三阶段 数据库实施/05_refunds.sql>)、[06 多店](<第三阶段 数据库实施/06_multi_shop.sql>)、[07 库存](<第三阶段 数据库实施/07_inventory.sql>)、[08 跨店结算](<第三阶段 数据库实施/08_checkout.sql>)，再执行 09。空实例按 01、02、05、06、07、08、09 顺序执行。03、04 的原始验收放在 02 后、05 前。升级后不要用旧脚本覆盖新视图。
   - 09 的首尾结果中，订单数、订单明细总额、退款总额、库存合计应保持一致。`invalid_payments`、`invalid_orders`、`stock_mismatches` 均应为 0。旧单不进入待付款，不会重新扣减或回补库存。
   - 08 的首尾结果中，订单数、明细总额、退款总额应分别相等。最后一行的 `invalid_orders`、`orphan_groups`、`stock_mismatches` 均应为 0。对账异常时保持停写，参见文末回退说明。
3. 如果执行了 06，检查其最后一行结果，`shop_mismatches` 应为 0。核对迁移前后账目，旧商品和订单归入“日用小铺”。06 会创建独立演示店主 `shop_owner`。如已存在同名普通顾客，脚本会中止，请在本地副本中将 06 里所有 `shop_owner` 替换为未占用的登录名再运行。
4. 用 IDEA 以 Maven 工程打开 [第四阶段 数据访问](<第四阶段 数据访问/README.md>)，设置 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD`，运行 `ShoppingLabApplication`。也可在该目录用 PowerShell 运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`，按提示填写 MySQL 凭据。
5. 应用账号需能读取业务表与两个视图。stock_log、user_account、user_role、category、shop、order_item、payment_record、shipment、order_status_log 需要 INSERT，product、shop_application、order_refund、checkout_group、sales_order 需要 INSERT 和 UPDATE，shop 还需 UPDATE，cart_item 和 user_address 需要 INSERT、UPDATE 和 DELETE。若原账号已有库级增改权限，注意补齐新表的读取及两张表的删除权限。迁移请用具备建表、修改表、创建及删除例程、执行例程和重建视图权限的账号。

## 三个入口

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。

| 角色 | 入口 | 验收操作 |
| --- | --- | --- |
| 顾客 buyer_lin、buyer_zhou 或新注册账号 | [个人信息](http://127.0.0.1:8080/profile.html) | 申请开店、刷新进度、重新申请。按订单号查询本人订单。 |
| 平台管理员 shop_admin | [平台后台](http://127.0.0.1:8080/admin.html) | 同意开店或填写拒绝原因，管理营业状态、监管下架及全站分类。 |
| 演示店主 shop_owner 或新获批顾客 | [商家工作台](http://127.0.0.1:8080/merchant.html) | 维护本店商品、调整库存、查本店订单和审核退款，点“切换到顾客端”到其他店购物。 |

## 第四轮付款与履约

### 双店演示

1. 顾客选中两家店的商品，在确认页提交。每张店铺订单进入“待付款”，此时已预占商品，尚未扣款。可在[我的订单](http://localhost:8080/orders.html)按结算组操作，按订单号查到单笔时点“查看整组并付款”。
2. 点“模拟付款”并确认整组金额。系统只做本地模拟，不接入真实支付。付款金额由服务端汇总所有成交行计算，与商家之后调整的价格无关。付款成功后整组转为已付，各店订单分别进入“待发货”。
3. 用另一浏览器登录甲店，在[商家工作台的本店订单](http://localhost:8080/merchant.html#sales)填写模拟物流单号，例如 `LAB-A-2026-01`，点击“确认发货”。仅甲店订单进入“待收货”。乙店仍能单独处理自己的订单。商家不能查看未付款、已取消、超时或已退款订单的收货地址。
4. 顾客刷新“我的订单”，核对物流单号，点击“确认收货”。展开“订单记录”查看待付款、待发货、待收货、已完成的时间。店铺暂停营业不影响已有订单的履约。
5. 另开一组订单测试“取消整组订单”。未付款时允许取消，两店库存一并释放，已选商品不会自动加回购物车。超过 15 分钟未付款自动关闭。服务运行时每 5 秒扫描一批，重启后补处理停机期间的超时组。判断是否准时以数据库时间为准，页面倒计时仅用于提示。
6. 对已付款未发货的订单可申请本店整单退款。待审时暂停发货，审核拒绝后恢复发货入口，审核同意逐行回补并标为已退款。旧版历史成交仍支持原整单退款。已发货的订单不能直接退款入库，退货验收、部分退款和争议处理留到第五轮。

### 关系模式、状态与事务

```mermaid
erDiagram
    checkout_group ||--o| payment_record : pays
    checkout_group ||--|{ sales_order : splits
    sales_order ||--o| shipment : ships
    sales_order ||--|{ order_status_log : records
    sales_order ||--|{ order_item : contains
    sales_order ||--o| order_refund : refunds
    sales_order ||--o{ stock_log : changes
```

| 关系及新增字段 | 键和约束 |
| --- | --- |
| checkout_group 增加 pay_status、expires_at | 新组为 UNPAID，截止点为数据库创建时间加 15 分钟。按状态、截止时间、组号建联合索引，扫描最先到期的组。 |
| sales_order 增加 order_status | 同组未付订单只可整体付款或关闭。付款后按本店订单号独立履约。旧记录按 LEGACY 或 REFUNDED 迁移。 |
| payment_record(group_id, paid_amount, paid_at) | 组号既是主键又是外键，限制每组最多一笔模拟付款。已退款记录仍保留原支付总额。 |
| shipment(order_id, tracking_no, shipped_at) | 订单号既是主键又是外键。相同单号重试返回成功，不能覆盖已登记单号。 |
| order_status_log(event_id, order_id, actor_id, from_status, to_status, created_at) | 事件号为主键。当前流程中同一订单只能进入每种状态一次，订单号与目标状态组合唯一。按订单号、事件号查轨迹。超时任务与历史迁移没有人工操作人。 |
| stock_log 增加 RESERVE、RELEASE | 预占为负，取消或超时释放为正。沿用订单号、商品号、类型的唯一约束。SALE 只用于展示旧流水。 |

模拟支付、物流和状态日志的非键属性依赖本关系的候选键，满足第三范式。订单表保留当前状态供条件更新，状态日志保留变更历史。当前状态、时间记录及库存流水在同一事务内提交。历史单不会补造支付时间或物流单号，迁入事件的时间为登记时间。

- 付款和取消分别使用 `PUT /api/me/groups/{组号}/pay` 与 `PUT /api/me/groups/{组号}/cancel`。请求正文为 JSON 空对象。先锁定本人结算组，再用单独的 SQL 读取数据库当前时间决定结果。超过截止时间时，即使扫描尚未运行，也会先关闭并释放库存，再向付款方返回 409。相同操作重试不会重复写流水。
- 成功付款写入一条支付记录，库存不再扣减。取消或超时按商品号升序锁行释放预占。补货时为尚未释放的预占量预留整数容量，避免释放库存溢出。付款、取消或超时只有一个结果能生效。
- 发货使用 `PUT /api/merchant/orders/{订单号}/ship`，提交 `{"trackingNo":"LAB-A-2026-01"}`。收货使用 `PUT /api/me/orders/{订单号}/receive`，提交空对象。两端分别通过 `GET /api/merchant/orders/{订单号}/events` 和 `GET /api/me/orders/{订单号}/events` 查询本店或本人的轨迹。
- 退款申请与发货争用同一张店铺订单的行锁。先申请则暂停发货，先发货则拦截直接退款。不同店铺的其他子单可继续履约。

在 DataGrip 中将下方组号替换为演示值。按店查看付款、物流、预占和释放数量。支付金额属于整组，同一组只计算一次。

```sql
USE shopping_lab;
SET @demo_group = 1;
SELECT g.group_id, g.pay_status, g.expires_at, p.paid_amount, p.paid_at
FROM checkout_group g LEFT JOIN payment_record p USING (group_id)
WHERE g.group_id = @demo_group;

SELECT o.order_id, o.shop_name, o.order_status, s.tracking_no,
       COALESCE(SUM(IF(l.change_type='RESERVE',-l.delta,0)),0) AS reserved_qty,
       COALESCE(SUM(IF(l.change_type='RELEASE',l.delta,0)),0) AS released_qty
FROM sales_order o LEFT JOIN shipment s ON s.order_id=o.order_id
LEFT JOIN stock_log l ON l.order_id=o.order_id
WHERE o.group_id=@demo_group
GROUP BY o.order_id, o.shop_name, o.order_status, s.tracking_no;
```

## 第三轮跨店结算

1. 登录顾客账号，在[收货地址](http://localhost:8080/addresses.html)新增地址。也可从个人信息进入，或在确认页直接新增。请使用虚构信息演示。
2. 在[商品目录](http://localhost:8080/shop.html)点“查看详情”，选择“加入购物车”。同一商品合并数量，同名但不同店铺的商品分开保存。购物车不锁库存，每种商品数量范围为 1 至 9999。
3. 在[购物车](http://localhost:8080/cart.html)勾选部分商品或全选，点击“去结算”。每次最多选 100 种。确认页按店列出单价、数量、小计和整笔总额。直接购买仍可从详情进入，两种入口都需要已保存的地址。
4. 点击“确认购买”后，当前版本先预占库存，付款见第四轮说明。任一商品缺货、变价、下架、店铺停业，或地址版本、购物车数量发生变化，整笔不成交。成功后只移除选中行。
5. 网络异常可点“只查询结果”。重试需要明确点击“重新提交购买”。原标签页刷新保留请求号。如果未查到结果，暂不购买只会清除本地记录，无法撤回已发出的请求。关闭标签页或重试前可到[我的订单](http://localhost:8080/orders.html)核对。
6. 订单号定位一张店铺订单，点击结算组可查看同一次购买的所有订单。历史成交和已付款未发货订单可按店申请整单退款。商家从“退款审核”进入本店订单明细，批准后逐行退回库存，不影响同组其他店铺。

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
python "第五阶段 数据库应用系统设计/verify_fulfillment.py" --port 8080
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

### 第四轮测试记录

在独立 MySQL 8.4 库和打包应用上执行所有五套接口脚本。第四轮脚本可额外传入 `--wait-expiry`，再用约 15 分钟等待一组订单自然超时。下方超时实测通过在临时库仅提前测试组的截止时间完成，另行核对新建组的实际期限为 900 秒。

| 用例 | 核验结果 |
| --- | --- |
| 旧库、已产生新交易的库重复执行 09 | 旧订单和退款金额、库存合计均保留，升级检查三项为 0。 |
| 并发付款、并发取消、付款与取消竞争 | 付款不再扣库存，重复取消只释放一次。付款和取消竞争三轮，每轮一种结果生效，两店状态一致。 |
| 支付与时限 | 下单后持有结算组行锁，使排队的付款跨过截止点，付款返回 409。另一组由定时任务关闭，均仅写一笔对应商品的释放流水。截止前已付的组在扫描后仍为待发货。 |
| 故障回滚 | 临时触发器分别阻止支付记录、库存流水插入，两个操作均回滚至待付款，原状态日志未多写，撤销故障后重试成功。 |
| 店铺隔离和履约 | 跨店发货、覆盖物流单号和替他人收货均被拒绝。甲店已完成时乙店仍待发货。乙店退款只恢复本店库存。 |
| Edge 操作 | 顾客提交、整组付款，商家查询并发货，顾客在 390 像素宽的页面确认收货并查看四步记录。另验证整组取消。 |

## 回退

### 第四轮回退

保持停写，记录报错并保留现库完整副本。需要回退时，在独立实例恢复 09 前的备份，用第三轮提交 `f3ebe5f` 核对订单、退款和库存再切换。已有新交易时须另外核对未付预占、已付记录与物流增量。旧版无法区分已取消、待付款与已付款，不能直接用旧应用接入升级后的库。

### 第三轮回退

MySQL 的 DDL 会隐式提交。停写并保留故障库，记录失败步骤。若正式回退，在独立实例恢复 08 之前的完整备份，用第二轮提交 `803cefe` 的应用核对订单、明细、退款、库存和在售视图后切换。若已有新交易，先保留并核对增量。多行订单无法无损写回旧版单行表，不要直接删除新增字段或用旧脚本覆盖现库。

### 第二轮回退

第二轮升级失败时停止写入，检查报错并在修复后重跑 07。若需退回第一轮，在独立实例恢复 07 之前的完整备份，使用提交 `8130d60` 的服务复核后切回。保留升级后产生的新交易、图片和流水副本并先核对增量。若重跑 06，须随后重跑 07 更新在售视图。

### 第一轮回退

MySQL 结构变更会自动提交。迁移异常时先保持停写，记录失败步骤。修正后可重跑 06。需要回退时，在独立实例用升级前备份恢复同名库，核对用户、订单、明细、退款和库存，使用基线提交 `5b1f1f7` 的应用连接恢复实例验证后再切换。升级后若已有新增交易，先保留现库完整副本并核对增量，避免用旧备份覆盖新订单。
