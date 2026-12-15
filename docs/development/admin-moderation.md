# 第四轮补充 · 店铺管理与商品监管

## 范围修订

按最新选择，取消原开发方案中的按商品、按数量部分退款。跨店交易仍拆为多张店铺订单，每张店铺订单可以独立发起整单退款。[第五轮](after-sales.md)已实现退货验收、平台介入和按店销售与退款统计。验收用例相应改为整单售后、重复审核和跨店隔离。第六轮继续进行性能测试、异设备恢复和交付演示。

## 启动及演示

1. 旧库完成 09 后，在 DataGrip 整文件运行 [10_admin_moderation.sql](../../database/migrations/10_admin_moderation.sql)。应用账号需要对新表进行 SELECT、INSERT。新实例可直接用[整库脚本](../../database/init/shopping_lab_full.sql)。重启服务后到[个人信息](http://127.0.0.1:8080/profile.html)登录管理员。
2. 在[店铺管理](http://127.0.0.1:8080/admin.html#shops)按店名、店主登录名或编号搜索，也可按营业状态筛选。查看详情可核对开店时间、简介、商品总数、顾客可见数和平台下架数。点击“查看商品”会打开已选中该店的监管页面，浏览器后退可回到原筛选位置。
3. 在[商品监管](http://127.0.0.1:8080/admin.html#products)组合筛选关键词、店铺、分类和状态。编号精确匹配，名称按字面子串匹配。点店铺筛选标签的叉号可清除店铺条件，重置清空全部条件。查看详情可同时看到库存、商家上下架设置和平台限制。
4. 仅在测试店铺演示暂停或下架。弹窗中核对对象与影响，填写 1 至 200 字原因后确认。用另一个浏览器登录该店的[商家工作台](http://127.0.0.1:8080/merchant.html)，刷新后查看暂停提示或商品下架原因。店铺暂停后商品从顾客目录隐藏，已有订单仍能履约和售后。
5. 恢复营业、解除限制时可以填写备注。恢复营业不解除商品限制，解除商品限制也不会修改商家选择的上下架状态。管理员在[操作日志](http://127.0.0.1:8080/admin.html#logs)按类型查看操作人、时间、对象和原因。10 以前的操作不补写虚构日志。

## 状态和数据一致性

列表主状态按优先级依次判断平台下架、店铺暂停营业、商家下架、已售罄、在售。售罄商品仍可在顾客目录查看，勾选“仅看有货”时隐藏。商家、管理员共用同一状态表达式。顾客端沿用 `v_active_product`，不会收到监管原因。

| 管理员接口 | 约定 |
| --- | --- |
| GET /api/admin/platform | 返回店铺汇总、分类及申请。店铺列表在浏览器筛选、分页，商品列表另行请求 |
| GET /api/admin/products | 支持 keyword、shopId、categoryId、status、page、pageSize。状态可选 ON_SALE、SOLD_OUT、INACTIVE、BLOCKED、SHOP_PAUSED |
| GET /api/admin/products/{id}/image | 仅管理员可查看未公开的商品上传图片 |
| PUT /api/admin/shops/{id} | enabled 为 false 时必须提供 reason |
| PUT /api/admin/products/{id}/moderation | blocked 为 true 时必须提供 reason |
| GET /api/admin/logs | 按 action 筛选，按日志编号倒序分页 |

商品和日志在数据库分页，页码从 1 开始，默认每页 10 条，上限 100 条。监管操作根据会话识别管理员，在事务中锁定目标行，写入状态和日志。前端提供 expectedLogId 校验弹窗对应的操作版本。重复设置相同状态不会新增记录。日志写入失败会回滚状态。商家只能通过本店目录查看当前限制原因。

`admin_action_log` 以 log_id 为主键，admin_id 关联账号。店铺、商品、入驻申请和分类通过各自的外键关联，CHECK 限制操作类型和对象的组合。保留操作当时的名称。按店铺和商品分别建立联合索引，用于查询最近一条处理记录。

## DataGrip 核对

```sql
SELECT l.log_id, l.created_at, u.login_name, l.action_type, l.shop_id,
       l.product_id, l.target_name, l.reason
FROM shopping_lab.admin_action_log l
JOIN shopping_lab.user_account u ON u.user_id = l.admin_id
ORDER BY l.log_id DESC LIMIT 20;
```

在独立实验库运行 `python tests/run_tests.py --port 8081 --suite admin`。将 8081 替换为连接该库的应用端口。随后运行[当前库核验](../../database/verification/verify_current_schema.sql)比对库存、订单及款项。
