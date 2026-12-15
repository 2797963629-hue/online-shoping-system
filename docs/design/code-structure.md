# 代码导航

入口在 `src/main/java/cn/edu/shoppinglab/ShoppingLabApplication.java`。按业务查找同名包，较小的模块将控制器、服务与 Mapper 放在一起。

| 功能 | 查找位置 |
| --- | --- |
| 登录、注册、会话 | `account` 处理账户，`common/security` 校验会话、角色与店铺归属 |
| 通用错误、输入校验 | `common/exception` 统一处理业务异常，`common/validation` 校验价格、整数和名称 |
| 收货地址、购物车 | `address` 和 `cart` 各自维护顾客记录，结算时按版本和数量复核 |
| 店铺、平台、分类 | `shop` 处理申请与审批事务，`admin` 提供平台接口，`category` 维护商品分类数据 |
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

## 前端和资源

页面入口保留在 `src/main/resources/static`，页面 URL 不变。`assets/js` 下按 `customer`、`merchant`、`admin` 区分角色，`common` 存放共享请求、金额、商品图片和履约逻辑。样式在 `assets/css`，默认配图在 `assets/images/products`。商家上传的图片仍通过商品接口读取。

数据库连接配置位于 `src/main/resources/application.properties`。商品查询 XML 位于 `src/main/resources/mappers`，其余 SQL 可从业务包中的 Mapper 注解查找。
