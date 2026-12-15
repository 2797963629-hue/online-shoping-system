# MySQL 数据库脚本

目标库为 `shopping_lab`，使用 MySQL 8.4。先在 DataGrip 核实连接的主机和端口。脚本会显式选择库名，请在同一连接中整文件运行，遇到错误就停止。建表、改表和创建视图会自动提交。

## 选择执行方式

| 当前情况 | 操作 |
| --- | --- |
| 已完成 09 | 备份后按顺序执行 [10 平台监管](migrations/10_admin_moderation.sql)、[11 售后与统计](migrations/11_order_returns.sql) 和 [12 平台裁决](migrations/12_arbitration.sql) |
| 已完成 10 | 停止写入并完成备份，在 DataGrip 中整文件执行 [11 售后与统计](migrations/11_order_returns.sql) 和 [12 平台裁决](migrations/12_arbitration.sql)，核对权限后再启动应用 |
| 已完成 11 | 停写并备份，整文件执行 [12 平台裁决](migrations/12_arbitration.sql)，核对权限并重启应用 |
| 已完成 12 | 执行 [当前库核验](verification/verify_current_schema.sql) 即可 |
| 全新实验实例或空库 | 执行一次 [shopping_lab_full.sql](init/shopping_lab_full.sql)，再核验 |
| 已有旧版数据 | 停止写入并备份表、数据及视图，按下表补齐缺少的迁移，再核验 |
| 从头复现第三阶段实验 | 在另一个空实例按 [01 建表](init/01_schema.sql) → [02 样例](init/02_seed.sql) → [03 查询](verification/03_verify.sql) → [04 约束](verification/04_constraints.sql) 执行，然后按顺序完成 05 到 12 |

整库脚本直接创建当前表、索引、约束、视图及演示数据。成功会返回 `INITIALIZED`。库中已有表或视图时返回 `SKIPPED_NONEMPTY`，跳过建表和写入。若此前建库中途中断，应先核对对象和报错，跳过提示不能证明库完整。不要在升级后的库执行 01 或 02，03、04 的预期只适用于早期五表结构。

## 旧库迁移顺序

| 文件 | 作用与核对项 |
| --- | --- |
| [05_refunds.sql](migrations/05_refunds.sql) | 整单退款申请和审核记录 |
| [06_multi_shop.sql](migrations/06_multi_shop.sql) | 店铺入驻、角色授权和数据归属，`shop_mismatches` 应为 0 |
| [07_inventory.sql](migrations/07_inventory.sql) | 图片、编辑版本与库存流水，`stock_mismatches` 应为 0 |
| [08_checkout.sql](migrations/08_checkout.sql) | 地址、购物车、结算组与拆单，订单异常、孤立结算组及库存差异均为 0 |
| [09_fulfillment.sql](migrations/09_fulfillment.sql) | 付款、超时、物流和订单状态日志，支付、订单及库存异常均为 0 |
| [10_admin_moderation.sql](migrations/10_admin_moderation.sql) | 只新增平台操作日志表，可重复运行。历史状态保留，早期未记录的原因显示为“此前未记录原因” |
| [11_order_returns.sql](migrations/11_order_returns.sql) | 调整直接退款的唯一索引及审核约束，保留撤销记录，新增退货、争议表与已退款视图。重复运行后应无重复退款 |
| [12_arbitration.sql](migrations/12_arbitration.sql) | 新增店铺退货地址，扩展退货状态、双方补证和超时记录，更新退款视图。旧的待裁定申请保持原状态 |

12 保留旧订单的地址快照。旧版待寄回的申请从升级时起有 7 天寄回，已寄出的包裹从商家确认签收后开始计时。完成升级后请店主在[店铺设置](http://127.0.0.1:8080/merchant.html#settings)填写默认退货地址。

11 采用单条 ALTER 调整 `order_refund`，原记录保留。升级后需用当前库核验脚本检查退款及库存。09 的旧核验只适用于当时尚无退货的状态。切换前对比店铺数、订单数、明细金额、已退款总额和商品库存。

06 会将旧商品和订单归入“日用小铺”，并建立演示店主 `shop_owner`。若已有同名普通顾客，先在 06 的本地副本中统一替换为未占用的登录名。08、09 需核对脚本首尾的订单数、明细总额和退款金额，09 还需核对库存合计。旧成交保留原有记录，避免二次扣减。出现差异时保持停写，参考[回退指南](../docs/guides/rollback.md)。

## 核验结果

运行 [verify_current_schema.sql](verification/verify_current_schema.sql)。该脚本只读取元数据和业务数据。

1. 第一组结果依次应为 21 张 InnoDB 表、3 个视图和 3 个履约字段。若缺少字段，在 DataGrip 中刷新数据源并核实迁移执行记录。
2. 第二组核对库存流水、店铺归属、孤立结算组、支付、订单状态、退款、退货、回补、争议和处理时限，十列都应为 0。
3. 第三组显示实际业务汇总。刚初始化的样例有 8 件商品、7 件在售、3 笔历史订单，明细总额 123.30 元，库存合计 106 件。产生交易后这些数字会变化。

## 权限和维护

初始化和迁移账号需要相应的建库、建表、改表、创建和删除例程、执行例程、视图及数据读写权限。应用启动使用独立账号，凭据留在本机。

| 操作 | 对象 |
| --- | --- |
| SELECT | 全部业务表和三个视图（含 `v_refund_settlement`） |
| INSERT | `stock_log`、`user_account`、`user_role`、`category`、`order_item`、`payment_record`、`shipment`、`order_status_log`、`admin_action_log` |
| INSERT、UPDATE | `product`、`shop`、`shop_application`、`order_refund`、`order_return`、`shop_return_address`、`after_sale_dispute`、`checkout_group`、`sales_order` |
| INSERT、UPDATE、DELETE | `cart_item`、`user_address` |

以后增加迁移时，同步更新整库脚本和只读核验。在两个独立的空实例分别验证整库初始化和按号升级，对比表定义、视图和样例数据。自动分配的下一编号及初始化时间可能不同。
