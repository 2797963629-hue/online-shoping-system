# 代码导航

入口在 `src/main/java/cn/edu/shoppinglab/ShoppingLabApplication.java`。按业务查找同名包，较小的模块将控制器、服务与 Mapper 放在一起。

| 功能 | 查找位置 |
| --- | --- |
| 登录、注册、会话 | `account` 处理账户，`common/security` 校验会话、角色与店铺归属 |
| 商家咨询与平台客服 | `conversation` 校验咨询对象、收发文本消息、关联商品和订单、记录已读位置与平台处理状态 |
| 通用错误、输入校验 | `common/exception` 统一处理业务异常，`common/validation` 校验价格、整数和名称 |
| 收货地址、购物车 | `address` 和 `cart` 各自维护顾客记录，结算时按版本和数量复核 |
| 店铺、平台、分类 | `shop` 处理申请与审批事务，`admin` 提供平台接口，`category` 维护商品分类数据 |
| 商家工作台、平台总览 | `overview` 提供两套只读概览，复用 `refund/StatisticsMapper` 的成交和退款口径 |
| 商品与库存 | `product` 包含商品查询和商家维护，`inventory` 处理调整、预占、释放及流水 |
| 结算和订单 | `order/controller` 接收请求，`service` 拆单、聚合明细和维护状态，`mapper` 访问数据，`dto` 定义请求和响应 |
| 付款、发货、售后 | `payment` 处理付款、取消、超时，`shipment` 负责发货和收货，`refund` 负责申请、审核和库存回补 |

## 跟踪一次下单

1. `checkout.html` 加载 `assets/js/customer/checkout.js`。请求携带请求号、地址版本、商品数量和确认价格。
2. `CheckoutController` 将单品购买和购物车结算传给 `CheckoutService`。服务先检查重复请求，再校验地址和商品，按店生成订单并写入库存流水。
3. `PaymentService` 处理整组付款或关闭。超时扫描由 `PaymentTimeoutScheduler` 触发。发货和退款按店铺订单处理。
4. 支付、发货和退款的状态切换统一调用 `OrderStatusService.transition`，要求已有事务，状态与日志一同提交。查询由 `OrderQueryMapper` 读取明细，`OrderQueryService` 聚合并按角色处理收货信息。

## 跟踪一次售后

`refund` 包中的 `RefundService` 负责直接退款，`ReturnService` 负责寄回和验收，`DisputeService` 负责申诉与平台裁定。三者共用 `AfterSaleService` 的店铺订单锁、金额复核和退款结算。`StatisticsMapper` 按店聚合原成交行与已完成退款。`ReturnAddressMapper` 按当前店铺获取退货地址，`ReturnDeadlineScheduler` 扫描到期及待提供地址的记录，由 `ReturnService.advance` 逐单锁定并复核。三个页面共享 `assets/js/common/after-sale.js` 和 `assets/css/after-sale.css`。

## 工作台数据

- `GET /api/merchant/overview` 由登录身份确定店铺。待发货数量排除退款待审和争议待裁定的订单。列表按下单时间取最早四笔，每笔带完整商品明细。待验收只统计商家已签收的退货。
- `GET /api/admin/overview` 统计待审入驻、待处理争议、营业中店铺和在售商品，按累计净销售额列前四家店，并返回最近三条操作日志。入驻和争议详情继续使用原有管理接口。
- 两个接口均禁止缓存。数量统计覆盖全部符合条件的记录，页面节选条数不影响总数。回归用例见 [test_overview.py](../../tests/integration/test_overview.py)。

## 实时更新

`events/ChangeEvents` 收集本次操作影响的接收方与主题。Spring 事务提交后按接收方合并发送，回滚不发送。单语句自动提交的写操作在成功后通知。超时关单和售后定时任务沿用相同的业务服务。

`GET /api/events?scope=...` 返回 SSE 流。连接建立时发送 `ready`，每 15 秒发送心跳注释。业务事件 `change` 只包含主题，例如 `{"topics":["orders","products"]}`。页面仍通过原有 HTTP 接口读取授权范围内的最新内容。

| scope | 接收范围 | 可能的主题 |
| --- | --- | --- |
| `catalog` | 公开商品目录 | `catalog` |
| `customer` | 登录顾客本人 | `cart`、`orders`、`profile`、`messages` |
| `merchant` | 当前店主的店铺 | `products`、`orders`、`shop`、`messages` |
| `admin` | 平台管理员 | `platform`、`products`、`orders`、`messages` |

`common/ui.js` 的 `Gogo.live` 在 120 毫秒内合并主题，串行执行同一订阅的读取。页面隐藏或离线时断开，恢复后重新读取。断线时逐步延长重连间隔，最长约 30 秒。前台页面正常连接时每 90 秒核对一次，长连接不可用时每 10 秒核对一次。后台页面通过 `common/desk-live.js` 检查账号、模块和请求顺序，跳过正在填写的区域，稍后补读。

当前适合单个应用实例。连接保存在本进程内存中，服务重启不保留历史事件，重连后以最新业务数据为准。直接修改数据库或其他应用实例提交的变更不会触发本进程推送。反向代理需允许持续传输事件流，避免缓存或缓冲该接口。

## 客服消息如何分流

1. 顾客从 `messages.html` 发起咨询。`customer/messages.js` 准备商品或本人订单的关联信息。首条消息提交到 `POST /api/me/conversations`，带上 `channel`、文本和请求号。服务端通过商品或本人订单确定 `MERCHANT` 对应的店铺。`PLATFORM` 可以关联本人订单，也可以直接咨询。
2. `common/inbox.js` 共用三端会话界面。列表接口为 `/api/{scope}/conversations`，其中 `me` 只处理本人咨询，`merchant` 只处理本店咨询，`admin` 只处理平台咨询。会话下的 `/{id}/messages` 支持发消息及按 `before` 分页读取，每页最多 50 条。其他页面只请求 `/api/{scope}/conversations/unread` 获取角标总数。
3. 事务提交后双方收到 `messages` 通知。页面可见且滚动到最新消息时通过 `PUT /{id}/read` 提交已读位置，仅通知己方更新角标。平台管理员共用客服侧的已读位置，可通过 `PUT /api/admin/conversations/{id}/resolve` 标记已解决，后续新消息会重新打开会话。

## 前端和资源

`profile.html` 与 `customer/account.js` 负责个人中心，默认显示购物订单。`?view=addresses` 加载地址簿，`?view=account` 展示账户资料，`?view=shop` 展示入驻进度。原有的 `orders.html` 和 `addresses.html` 会转到相应页面。订单商品名和单价沿用成交快照，配图使用当前在售商品的公开图片。商品下架后仍保留原订单明细。

页面入口在 `src/main/resources/static`。`shop.html` 与 `login.html` 分别对应 `assets/js/customer/product-catalog.js` 与 `login.js`。`common/ui.js` 负责商城导航、购物车角标、商品配图和登录回跳地址校验。商家与管理员页面由 `merchant` 和 `admin` 目录下的脚本驱动，共享 `common/desk.js`。样式在 `assets/css`，品牌素材与样例商品图在 `assets/images/brand`。商家上传的商品图优先显示。

数据库连接配置位于 `src/main/resources/application.properties`。商品查询 XML 位于 `src/main/resources/mappers`，其余 SQL 可从业务包中的 Mapper 注解查找。
