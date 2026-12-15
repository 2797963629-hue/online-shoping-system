# 第五轮 · 整单售后与销售统计

一个结算组可包含多家店铺，每家店的订单单独处理。顾客退回某店的整单商品，其他店的订单、物流和库存不变。沿用实验环境的模拟支付和模拟退款，物流由双方录入，申诉凭证采用文字说明。

## 三个窗口走通一笔退货

分别用三个浏览器配置文件登录顾客、店主、平台管理员，避免共享会话。在单独的测试库演示。每次换角色后刷新对应页面，按店铺订单号核对记录。

1. 顾客登录 [我的订单](http://127.0.0.1:8080/orders.html)，新建一笔订单并模拟付款。店主在 [本店订单](http://127.0.0.1:8080/merchant.html#sales) 填写发货单号。
2. 顾客在待收货或已完成的订单下展开「申请整单退货退款」，核对件数与金额，填写原因。商家同意前请等待，提交寄回物流前可撤销并重新申请。
3. 店主在 [退货验收](http://127.0.0.1:8080/merchant.html#returns) 核对商品、数量和退货原因，填写完整收件信息并同意寄回。此时尚未退款，库存不变。
4. 顾客刷新订单，按退货地址寄回全部商品，填写快递公司和单号。提交后不能撤销或更改单号。
5. 店主刷新退货列表，核对包裹内全部商品可再次销售后点「验收通过并退款」。订单变为已退款，原发货单号和寄回单号均保留。验收不合格需写明原因，库存和退款额保持不变。
6. 分别核对 [商家销售统计](http://127.0.0.1:8080/merchant.html#statistics) 与 [平台销售统计](http://127.0.0.1:8080/admin.html#statistics)。前者只显示本店，后者按店铺列出并汇总。库存变化可在 [库存流水](http://127.0.0.1:8080/merchant.html#inventory) 查询。

## 未发货订单与争议

未发货的已付款订单、迁入的历史成交使用「申请退款」和 [退款审核](http://127.0.0.1:8080/merchant.html#refunds)。审核前可撤销，撤销后允许重新提交。商家对旧申请的审核不能影响新申请。退款待审及直接退款争议待裁定期间暂停发货。

商家拒绝后，顾客可在订单下展开「申请平台介入」，补充文字说明和凭据信息。每次申请的每个争议环节只允许提交一次。管理员在 [售后争议](http://127.0.0.1:8080/admin.html#disputes) 核对双方说明并填写裁定依据。若维持商家决定，记录驳回原因，不产生退款。若支持顾客，处理取决于争议环节。

| 争议环节 | 支持顾客后的结果 | 可售库存 |
| --- | --- | --- |
| 直接退款被拒，仍未发货或属于历史成交 | 按原成交金额整单退款 | 逐行回补 |
| 退货申请被拒 | 平台填写已核实的退货地址，顾客继续寄回 | 等验收通过再回补 |
| 退货验收未通过 | 整单退款，保留原验收失败记录 | 不回补，避免不合格商品重新出售 |

如果直接退款被拒后店主已经发货，顾客改走退货流程。待审核、待寄回、寄回途中或争议处理中暂停确认收货。验收未通过时，顾客实际取回全部商品后再确认取回。系统没有接入快递公司查询或第三方支付渠道。

## 统计口径和复核

销售额按已支付结算组及迁入的历史成交统计，包含后来退款的订单。未付款、取消、超时订单不计入。退款额只统计已实际完成的模拟退款。以成交行的单价乘数量计算金额，先按店铺订单汇总，再关联退款。净销售额等于销售额减退款额。

例如，甲店两本笔记本和三支笔合计 35.50 元，乙店数据线 9.00 元。全部付款后甲店整单退货验收通过，甲店销售额 35.50 元、退款额 35.50 元、净销售额 0 元，乙店仍为 9.00 元。平台净销售额增加 9.00 元。

在 DataGrip 中将示例编号换成本次店铺订单号，另外执行 [当前库核验](../../database/verification/verify_current_schema.sql)。九项异常数应全部为 0。

```sql
USE shopping_lab;
SET @oid = 5001;
SELECT order_id, order_status, shop_id FROM sales_order WHERE order_id=@oid;
SELECT refund_id, status, requested_at, withdrawn_at, reviewed_at FROM order_refund
WHERE order_id=@oid ORDER BY refund_id;
SELECT return_id, status, requested_at, reviewed_at, sent_at, inspected_at, withdrawn_at
FROM order_return WHERE order_id=@oid ORDER BY return_id;
SELECT kind, merchant_reason, status, admin_id, decision_note, decided_at
FROM after_sale_dispute WHERE order_id=@oid ORDER BY dispute_id;
SELECT * FROM v_refund_settlement WHERE order_id=@oid;
SELECT product_id, change_type, delta, reason FROM stock_log WHERE order_id=@oid ORDER BY log_id;
```

## 数据一致性

- 顾客按登录账号校验订单，店主按所属店铺校验订单，裁定和全平台统计校验管理员角色。暂停营业的店铺仍能处理已有售后。
- 先锁定店铺订单，再校验售后申请编号和进度。申请使用 UUID 去重，撤销后保留历史。唯一索引限制同一订单同时有效的申请。重复验收或裁定不能再次增加库存。
- 结算时按商品编号锁定成交行，核对本店订单金额及整组实付。退款进度、订单状态、订单状态日志和需要回补的库存流水在一个事务中提交。库存更新失败时整体回滚。
- 平台裁定独立记录在 `after_sale_dispute`。统一退款视图 `v_refund_settlement` 区分商家直接退款、退货验收退款及平台直接或验收争议退款。仅允许寄回的裁定不计入退款。

[版本迁移](../../database/README.md) · [测试入口](../../tests/README.md) · [回退方法](../guides/rollback.md)
