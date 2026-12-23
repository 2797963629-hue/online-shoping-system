# MySQL 数据库脚本

目标库为 `shopping_lab`，使用 MySQL 8.4。先在 DataGrip 核实连接的主机和端口。脚本会显式选择库名，请在同一连接中整文件运行，遇到错误就停止。建表、改表和创建视图会自动提交。

## 选择执行方式

| 当前情况 | 操作 |
| --- | --- |
| 已完成 09 至 11 | 停写并备份，按下表从下一号依次执行至 14，核对权限后再启动应用 |
| 已完成 12 | 停写并备份，整文件执行 [13 双客服](migrations/13_conversations.sql) 和 [14 商品详情](migrations/14_product_details.sql)，核对新表权限和当前库核验结果后重启应用 |
| 已完成 13 | 停写并备份，整文件执行 [14 商品详情](migrations/14_product_details.sql)，核验两列后再上线 |
| 已完成 14 | 执行 [当前库核验](verification/verify_current_schema.sql) 和 [逐单库存核验](verification/verify_order_stock.sql) |
| 全新实验实例或空库 | 执行一次 [shopping_lab_full.sql](init/shopping_lab_full.sql)，再核验 |
| 已有旧版数据 | 停止写入并备份表、数据及视图，按下表补齐缺少的迁移，再核验 |
| 从头复现第三阶段实验 | 在另一个空实例按 [01 建表](init/01_schema.sql) → [02 样例](init/02_seed.sql) → [03 查询](verification/03_verify.sql) → [04 约束](verification/04_constraints.sql) 执行，然后按顺序完成 05 到 14 |

整库脚本直接创建当前表、索引、约束、视图及演示数据。成功会返回 `INITIALIZED`。库中已有表或视图时返回 `SKIPPED_NONEMPTY`，跳过建表和写入。若此前建库中途中断，应先核对对象和报错，跳过提示不能证明库完整。不要在升级后的库执行 01 或 02，03、04 的预期只适用于早期五表结构。

## 可选的商城展示数据

完成迁移 14 或整库初始化后，可用 [导入脚本](demo/import_catalog.py) 一次追加 5 家店铺，每店 20 件带图在售商品。原有表结构、商品、订单和库存不变。该脚本只用于本机实验库，应用启动时不会自动执行。

**可选扩容至 1,000 件**　导入上述 100 件示例商品后，可按[千件商品演示目录](demo/catalog/README.md)核对现有商品和店铺，停写并备份后再增量导入。初始 8 件加示例 100 件的实验库新增 892 件，已有 111 件的本机库新增 889 件，最终均为 1,000 件。已导入示例商品的库无需重复运行原脚本。

| 店铺 | 店主登录名 | 主要商品 |
| --- | --- | --- |
| 青禾鲜食铺 | `demo_qinghe` | 水果、粮油、肉蛋和饮品 |
| 拾光家居 | `demo_shiguang` | 厨具、灯具和家居摆件 |
| 像素数码 | `demo_pixel` | 手机、电脑、耳机和数码配件 |
| 跃动运动馆 | `demo_yuedong` | 球类、运动鞋和训练装备 |
| 花间美妆配饰 | `demo_huajian` | 香氛、洗护、包袋和饰品 |

五个店主的教学口令均为 `ShopLab2026!`，可在[商家工作台](http://127.0.0.1:8080/merchant.html)查看本店商品、期初库存流水和退货地址。展示跨店拆单时，可用顾客账号在[商城](http://127.0.0.1:8080/shop.html)搜索「草莓」和「篮球」，各选一件加入购物车。

### 在另一套实验库复现

在仓库根目录使用 Python 3 运行下列命令。默认连接 `127.0.0.1:3306/shopping_lab`，可用 `--port` 与 `--database` 指定本机的其他实验库。脚本读取 `SHOP_DB_USER`、`SHOP_DB_PASSWORD`，未设置时提示输入 MySQL 凭据。

```powershell
python -m pip install "PyMySQL[rsa]"
python database/demo/import_catalog.py
```

脚本按名称复用分类，新增 100 条期初库存流水和 3,463 件库存，核验通过后一次提交。重复导入会返回 `SKIPPED_ALREADY_LOADED`，保留后续改价、上下架和交易记录。账号或店名冲突、图片缺失等错误会中止整批导入。执行后刷新商城，用[当前库核验](verification/verify_current_schema.sql)检查十项交易异常和四项客服异常均为 0。

[商品清单](demo/products.csv) 的 `dummyjson_id` 对应 [DummyJSON 商品数据集](https://dummyjson.com/docs/products) 的商品编号和[图片包](demo/images.zip)中同名的 JPEG 文件。原图取自对应商品的首张图片，转为 720 × 540 的 JPEG 后写入 `product.image_data`，展示时无需外网。中文商品名、规格、人民币定价、库存及[店铺和退货信息](demo/shops.csv)均按教学场景编排。[DummyJSON 许可说明](demo/DummyJSON-LICENSE.txt)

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
| [13_conversations.sql](migrations/13_conversations.sql) | 新增客服会话与消息表，可重复运行。已有消息和双方已读位置保留，初次升级时两张表均为空 |
| [14_product_details.sql](migrations/14_product_details.sql) | 为商品增加可空的介绍与规格，保留旧数据。脚本可重跑，若已有同名列定义不符则停止 |

13 中，`support_conversation` 用顾客与店铺的组合唯一键限定每店一个会话。平台会话的店铺编号为 NULL，另用生成列 `platform_customer` 的唯一键限定每位顾客一个平台会话。顾客与客服分别维护已读位置，同一平台收件箱的管理员共用客服侧进度。将平台会话标为已处理后，新消息会重新打开会话。

`support_message` 按发送账号与请求 UUID 去重。每条消息独立保存咨询时的商品名称和可选订单编号。查询历史时按会话和消息编号倒取 50 条，再按编号升序显示。会话列表按最新消息时间倒序排列，未读数只统计己方已读位置之后的对方消息。两张表均不需要应用账号的 DELETE 权限。

12 保留旧订单的地址快照。旧版待寄回的申请从升级时起有 7 天寄回，已寄出的包裹从商家确认签收后开始计时。完成升级后请店主在[店铺设置](http://127.0.0.1:8080/merchant.html#settings)填写默认退货地址。

11 采用单条 ALTER 调整 `order_refund`，原记录保留。升级后需用当前库核验脚本检查退款及库存。09 的旧核验只适用于当时尚无退货的状态。切换前对比店铺数、订单数、明细金额、已退款总额和商品库存。

06 会将旧商品和订单归入“日用小铺”，并建立演示店主 `shop_owner`。若已有同名普通顾客，先在 06 的本地副本中统一替换为未占用的登录名。08、09 需核对脚本首尾的订单数、明细总额和退款金额，09 还需核对库存合计。旧成交保留原有记录，避免二次扣减。出现差异时保持停写，参考[回退指南](../docs/guides/rollback.md)。

## 核验结果

运行 [verify_current_schema.sql](verification/verify_current_schema.sql)。该脚本只读取元数据和业务数据。

1. 第一组结果依次应为 23 张 InnoDB 表、3 个视图和 3 个履约字段。接着核对 `product_detail_columns` 为 2。若缺少字段，在 DataGrip 中刷新数据源并核实迁移执行记录。
2. 第三组核对库存流水、店铺归属、孤立结算组、支付、订单状态、退款、退货、回补、争议和处理时限，十列都应为 0。
3. 第四组显示实际业务汇总。刚初始化的样例有 8 件商品、7 件在售、3 笔历史订单，明细总额 123.30 元，库存合计 106 件。产生交易后这些数字会变化。
4. 第五组核对客服会话归属、消息发送者、商品与订单关联、双方已读位置，四列都应为 0。

## 权限和维护

初始化和迁移账号需要相应的建库、建表、改表、创建和删除例程、执行例程、视图及数据读写权限。应用启动使用独立账号，凭据留在本机。

| 操作 | 对象 |
| --- | --- |
| SELECT、LOCK TABLES | 全部业务表和三个视图（含 `v_refund_settlement`） |
| INSERT | `stock_log`、`user_account`、`user_role`、`category`、`order_item`、`payment_record`、`shipment`、`order_status_log`、`admin_action_log`、`support_message` |
| INSERT、UPDATE | `product`、`shop`、`shop_application`、`order_refund`、`order_return`、`shop_return_address`、`after_sale_dispute`、`checkout_group`、`sales_order`、`support_conversation` |
| INSERT、UPDATE、DELETE | `cart_item`、`user_address` |

MySQL 8.4 中，`user_account`、`order_item` 等只追加表也有 `FOR UPDATE` 查询，单独授予读取和新增权限会报 1142。这里给专用账号本业务库的 LOCK TABLES 权限，不授予修改历史流水的权限。该账号也能显式锁表，仅供受信应用使用，不对外开放。部署时参照 [应用权限](../deploy/02_app_grants.sql)，已有卷请先备份授权，在停写时检查专用账号与主机，按需替换账号后再执行。脚本会撤销该账号原有授权，禁止用于共享账号。

以后增加迁移时，同步更新整库脚本和只读核验。在两个独立的空实例分别验证整库初始化和按号升级，对比表定义、视图和样例数据。自动分配的下一编号及初始化时间可能不同。
