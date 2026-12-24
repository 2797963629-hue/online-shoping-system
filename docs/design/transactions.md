# 多商家交易设计与操作示例

## 系统边界

![三端访问同一应用，交易经 MyBatis 写入 MySQL，商品读取可启用分层缓存，提交后通过 SSE 通知](../images/architecture.svg)

三个页面由同一 Spring Boot 应用提供。提交后，[变更处理](../../src/main/java/cn/edu/shoppinglab/events/ChangeEvents.java)先使相关商品缓存失效，再发布变化主题。公开库存提示可带受影响的商品编号，浏览器用当前页和详情判断是否需要回查。涉及排序、可见性或提示范围不明确时重新获取列表，断线重连后也会重新校准。页面通过授权接口读取最新状态，成交和库存以数据库为准。

图下方是[第 19 轮的压测部署](../performance.md)。施压机不接收业务请求。另有一套[双应用故障演练](../../deploy/cluster.md)，使用 Nginx、Redis 共享会话和跨节点通知，关闭商品缓存。两种配置的测试结论分别记录。

登录顾客的商城、购物车和结算页按可见标签订阅 `GET /api/events?scope=storefront&expectedUserId=<顾客编号>`。服务端先核对当前会话的顾客角色，编号只用于识别换号，不能指定消息接收人。该连接同时登记在目录分组和本人索引中，使用同一发送队列、心跳和会话清理逻辑。目录和个人主题可以合帧。前端将公开回读错峰，个人消息单独处理。访客仍使用 `catalog`，原有 `customer`、`merchant` 和 `admin` 订阅保留。

**连续写入的代价**　商城目录按 64 组轮询，每次调度最多检查 8 组，以约 200 个订阅者为预算，至少处理 1 组。调度间隔为 50 ms。低负载时一轮约 400 ms。均分 1 万个订阅时，每组约 156 人，完整轮转的名义时间约为 3.2 秒。首次广播和连续变更都按组错开。各组独立记录已发送版本，末次变化仍能触发回读。浏览器还会等待 120–2,919 ms 再取最新目录，调度和网络拥堵会进一步增加等待。个人主题不参加公开分组限频。

**库存缓存**　启用单实例容量配置后，库存提交前后都大于零时，不影响“有货优先”、分类和页数。提交后移除对应商品详情、含该商品的缓存页和仍在加载的页面，保留无关结果。售罄、从零补货、改价、上下架、店铺状态变化等仍切换整套缓存。先失效再发通知，回滚不触发更新。交易始终在 MySQL 校验价格与库存。

## 一次跨店结算如何提交

```mermaid
sequenceDiagram
    participant U as 顾客
    participant C as CheckoutService
    participant I as InventoryService
    participant D as MySQL
    participant E as ChangeEvents
    U->>C: 结算请求号、地址版本、选中商品和确认价格
    C->>D: 占用顾客与请求号的唯一键，查询历史成交
    alt 已经成交
        C-->>U: 内容相同返回原结果，内容变化返回 409
    else 首次购买
        C->>D: 锁地址和选中购物车行，按商品编号升序锁商品并复核店铺
        C->>D: 按店建子订单和状态日志，批量写全部明细
        C->>I: 传入锁定时的库存和购买数量
        I->>D: 按店铺、商品和原库存更新，批量写预占流水
        C->>D: 按顾客、商品和数量删除选中行
        alt 任一校验或写入失败
            C->>D: 回滚整个结算组
            C-->>U: 返回失败，保留购物车
        else 全部通过
            C->>D: 提交
            D-->>E: 事务提交后回调
            E-->>U: 通知订单和购物车变化
            C-->>U: 结算组、完整子订单与总金额
        end
    end
```

商家分页使用一致性读。订单头按店铺和可发货条件筛选，按下单时间与订单号倒序多取一条，再用本页订单号批量查完整明细。游标编码时间精确到微秒，店铺和筛选必须匹配，权限由服务端会话确定。两次翻页之间数据可以变化，历史页收到新消息时提示回到最新。顾客仍使用完整结算组，避免跨店支付只汇总一页金额。

## 商家入驻与授权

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
    sales_order ||--|{ order_item : contains
    product ||--o{ order_item : sold
    sales_order ||--o| order_refund : requests
```

- `user_account.role_code` 兼容原登录资料。角色表及 `user_role(user_id, role_code)` 记录权限，复合主键防止重复授权。入驻申请按申请人和请求标识去重，生成列唯一索引限制每人的待审数量。
- `shop.owner_id` 和店名各自唯一。商品与订单按 `shop_id` 关联店铺，分别建立店铺与商品编号、店铺与成交时间的组合索引。订单上的店铺编号记录成交归属。库存调整、商品编辑、订单与退款查询均以服务端识别的店铺为限。
- 在售视图过滤平台下架商品和已暂停的店铺，订单视图保留历史交易。下单时锁定商品行并共享读取店铺状态。重复下单按顾客和原请求号返回同一成交记录。

## 商品和库存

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

## 跨店结算

1. 登录顾客账号，在[收货地址](http://localhost:8080/addresses.html)新增地址。也可从个人中心进入，或在确认页直接新增。请使用虚构信息演示。
2. 在[商城首页](http://localhost:8080/shop.html)点击「加购」，或点击图片、商品名进入详情后选择「加入购物车」。同一商品合并数量，同名但不同店铺的商品分开保存。购物车不锁库存，每种商品数量范围为 1 至 9999。
3. 在[购物车](http://localhost:8080/cart.html)勾选部分商品或全选，点击“去结算”。每次最多选 100 种。确认页按店列出单价、数量、小计和整笔总额。直接购买仍可从详情进入，两种入口都需要已保存的地址。
4. 点击“确认购买”后，当前版本先预占库存，付款见下文双店演示。任一商品缺货、变价、下架、店铺停业，或地址版本、购物车数量发生变化，整笔不成交。成功后只移除选中行。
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

## 付款与履约

### 双店演示

1. 顾客选中两家店的商品，在确认页提交。每张店铺订单进入“待付款”，此时已预占商品，尚未扣款。可在[我的订单](http://localhost:8080/orders.html)按结算组操作，按订单号查到单笔时点“查看整组并付款”。
2. 点“模拟付款”并确认整组金额。系统只做本地模拟，不接入真实支付。付款金额由服务端汇总所有成交行计算，与商家之后调整的价格无关。付款成功后整组转为已付，各店订单分别进入“待发货”。
3. 用另一浏览器登录甲店，在[商家工作台的本店订单](http://localhost:8080/merchant.html#sales)填写模拟物流单号，例如 `LAB-A-2026-01`，点击“确认发货”。仅甲店订单进入“待收货”。乙店仍能单独处理自己的订单。商家不能查看未付款、已取消、超时或已退款订单的收货地址。
4. 顾客刷新“我的订单”，核对物流单号，点击“确认收货”。展开“订单记录”查看待付款、待发货、待收货、已完成的时间。店铺暂停营业不影响已有订单的履约。
5. 另开一组订单测试“取消整组订单”。未付款时允许取消，两店库存一并释放，已选商品不会自动加回购物车。超过 15 分钟未付款自动关闭。扫描结束 5 秒后开始下一轮。每批最多 100 组，有积压时一轮最多连取 5 批。每组独立事务，失败时继续处理同批其他组，下一轮重试。重启后补处理停机期间到期的订单。是否准时以拿到组锁后的数据库时间为准，页面倒计时仅用于提示。
6. 对已付款未发货的订单可申请本店整单退款。待审时暂停发货，审核拒绝后恢复发货入口，审核同意逐行回补并标为已退款。旧版历史成交仍支持原整单退款。已发货的订单不能直接退款入库，已发货及已完成订单按单店整单退货，详见[第五轮验收与争议处理](../development/after-sales.md)。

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
