# 网上购物实验 · 第四阶段数据访问

本阶段使用 Java 21、Spring Boot、Spring MVC、MyBatis 和 MySQL，实现从浏览器到数据库的商品查询。浏览器返回 JSON，可直接与 DataGrip 的视图结果对照。

## 第一轮升级后的启动顺序

新库在 DataGrip 中依次执行 01、02、05、06、07、08、09。03 和 04 可在 02 后验收原始样例。已完成第三轮的库先停服、备份，只需完整执行 09_fulfillment.sql。检查对账结果及账号权限后再启动服务。详见[升级说明](../README.md)。

## 本机启动

1. 确认第三阶段的 `shopping_lab` 已建好。在 DataGrip 中执行 `SELECT COUNT(*) FROM shopping_lab.v_active_product;`，原始样例应为 7。
2. 在本目录打开 PowerShell，执行以下命令。脚本会提示输入连接 MySQL 的用户名和密码，密码输入时不回显。请使用具备当前升级说明中读写权限的实验账号。样例顾客账号 buyer_lin 用于应用层。
   
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
   ```

3. 看到 `Started ShoppingLabApplication` 后，在浏览器访问 <http://127.0.0.1:8080/products>。保持终端开启，按 Ctrl+C 停止服务。

脚本通过 Maven 启动，需安装 JDK 21、Maven，并允许首次下载依赖。默认数据库地址为本机 3306 端口。如使用其他端口，可先设置 `$env:SHOP_DB_URL = 'jdbc:mysql://127.0.0.1:3307/shopping_lab'`。应用端口可通过 `$env:SERVER_PORT = '8081'` 修改。

使用 IntelliJ IDEA 时以 Maven 项目打开本目录，选择 JDK 21。在 ShoppingLabApplication 的运行配置里设置环境变量 SHOP_DB_USER 和 SHOP_DB_PASSWORD，然后运行 main 方法。数据库口令仅在本机配置。

## 查询怎样到达数据库

`ProductController` 接收 GET 请求并绑定参数；`ProductService` 整理名称关键词，在 Spring 只读事务中调用 `ProductMapper`。MyBatis 根据 `src/main/resources/mappers/ProductMapper.xml` 生成带绑定参数的 SQL，通过连接池和 MySQL JDBC 驱动读取 `v_active_product`，按列名将每一行映射为 Product。价格使用 BigDecimal，库存以件计。数据源配置在 `src/main/resources/application.properties`。

列表支持名称子串、分类编号或组合筛选，并按商品编号升序展示。空关键字等同于省略；百分号和下划线按普通字符匹配。列表和详情共用在售视图，因此商品下架后两种入口均不可见。

## 验收

在浏览器地址栏把下表的路径接在 `http://127.0.0.1:8080` 后。预期数据来自第三阶段初始样例。

| 请求路径 | 预期 HTTP 结果 |
| --- | --- |
| /products | 200，返回 7 件在售商品，其中包含零库存商品 1002 |
| /products?keyword=笔 | 200，返回 1003、1004 |
| /products?categoryId=20 | 200，返回 1003、1004、1005 |
| /products?keyword=笔记&categoryId=20 | 200，只返回 1003 原木笔记本，12.50 元，余量 1 |
| /products?keyword=笔记&categoryId=10 | 200，空数组 [] |
| /products/1001 | 200，晴雨折叠伞，49.90 元，余量 3 |
| /products/1002 | 200，陶瓷马克杯，余量 0 |
| /products/1006 | 404，下架商品 |
| /products/999999 | 404，无此商品 |
| /products?categoryId=abc | 400，分类编号格式错误 |

上述用例已使用打包后的 Spring Boot 应用、独立 MySQL 8.4 实例和第三阶段 01、02 脚本实测。也可在 DataGrip 中执行以下查询，对照组合筛选的结果。

```sql
SELECT product_id, product_name, unit_price, stock_qty
FROM shopping_lab.v_active_product
WHERE category_id = 20 AND LOCATE('笔记', product_name) > 0
ORDER BY product_id;
```

如果第一次访问返回 500，请查看启动终端的数据库错误。Access denied 表示需要核对数据库账号、密码或查询权限；Unknown database 或视图不存在时，请核对 JDBC 地址与 DataGrip 连接是否指向同一个 MySQL 实例。

## 顾客页面

启动新版应用后，打开 <http://127.0.0.1:8080/shop.html>。顶部“我的订单”展示当前登录账户的历史成交明细，“个人信息”展示账户编号、登录名和角色，并提供退出登录。两页共用服务器会话。

未登录时可在「个人信息」或「我的订单」点击「注册顾客账号」。输入登录名和两次相同的密码，点击「注册并登录」。从购买页进入的顾客会回到原商品的确认页。已有账号可继续使用原口令登录。注册复用第三阶段的 user_account 表及登录名唯一索引；应用连接 MySQL 的账号还需具有该表的 INSERT 权限。

使用第三阶段样例应用账户 buyer_lin 和测试口令 ShopLab2026! 登录，可看到 5003 和 5001 两笔订单；退出后以 buyer_zhou 登录，可看到 5002。数据库查询账号需要 SELECT 权限来读取 user_account、v_order_detail 及该视图引用的底层表。若服务在此次更新前已启动，请重新运行 start.ps1 或在 IDEA 中重新运行 ShoppingLabApplication。

## 第五阶段 · 购买与商品管理

重启同一 Maven 项目。打开 <http://127.0.0.1:8080/shop.html>，选择有库存商品，进入详情，点击“前往购买”。顾客选择或新增收货地址，核对单价、数量和合计后确认，在“我的订单”按结算组模拟付款或取消。15 分钟内未付款会关闭并释放库存。如果没有收到下单结果，可先点“只查询结果”，再按需点击“重新提交购买”。刷新原标签页也会保留这笔请求，点击后才重新提交。已提交时返回原订单，尚未提交时按原数量和确认单价尝试下单。

在“个人信息”退出顾客账号后，以 shop_admin 登录可进入平台后台新增分类和审核开店。以 shop_owner 登录后点击“进入商家工作台”，可维护商品资料、增减库存和切换上下架状态。样例口令同上。新增商品初始为下架、零库存。库存调整框填写变化量，如 5 表示增加 5 件，-2 表示减少 2 件。

应用账号需要能读取业务表和视图。购物车与地址簿需要增删改权限，checkout_group 和 sales_order 需要新增和更新权限。payment_record、shipment、order_status_log 需要读取和新增权限。完整权限见仓库根目录 README。新订单的地址编号和版本都必填，旧版单品购买脚本应改用本仓库更新后的验收脚本。

## 模拟付款与履约

在顾客端完成模拟付款，以店主身份进入「商家工作台 → 本店订单」，查到订单后输入模拟物流单号并确认发货。顾客刷新「我的订单」，确认收货并展开「订单记录」。商家发货与顾客收货都按单店订单处理。尚未付款的订单可整组取消。关停应用期间到期的订单会在服务重启后补处理。

## 整单退款

05 创建退款表，08 将退款关联到店铺订单，每笔店铺订单可以包含多条明细。请按文首顺序完成迁移。应用连接账号需要 order_refund 的 SELECT、INSERT、UPDATE 权限。

1. 对历史成交或已付款未发货的订单，顾客进入「我的订单」，展开「申请退款」，核对该店铺订单的合计金额、填写原因，再点击「提交退款申请」。状态变为「退款待审核」，此时库存保持原值。
2. 所属店主登录后，在「个人信息 → 进入商家工作台 → 退款审核」查看申请。页面提供「刷新申请」。同意后，系统按成交单价和数量记录全额模拟退款，并将购买数量加回库存；拒绝时须填写原因。
3. 顾客刷新「我的订单」，可以看到已退款金额或拒绝原因。旧订单同样可以申请；已下架商品恢复库存后仍保持下架。每笔订单可发起一次整单申请，审核结果为最终状态。

在 DataGrip 中核对成交金额、退款状态和最终库存，可将下面的订单号替换为演示订单号。提交前后对比库存；同意后应增加原购买数量，拒绝时应保持原值。

```sql
SELECT d.order_id, d.quantity, d.sale_price, d.order_amount,
       r.refund_amount AS requested_amount, r.status, r.reviewed_at,
       p.stock_qty
FROM shopping_lab.v_order_detail AS d
JOIN shopping_lab.product AS p ON p.product_id = d.product_id
LEFT JOIN shopping_lab.order_refund AS r ON r.order_id = d.order_id
WHERE d.order_id = 5001;
```
