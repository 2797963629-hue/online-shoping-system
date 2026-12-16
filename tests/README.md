# 集成验收

使用 Python 3.10 或更新版本及标准库。测试通过本机 Spring Boot 接口操作，会创建账号、商品、订单、地址、退款和库存流水。**只在独立测试库运行**，这些数据会保留以便用 DataGrip 复核。

1. 在单独的 MySQL 实例按[数据库说明](../database/README.md)初始化样例。保留演示账号、默认店铺和分类。
2. 通过 `SHOP_DB_URL`、`SHOP_DB_USER`、`SHOP_DB_PASSWORD` 把测试服务指向该实例，设置 `SERVER_PORT`。下文假设应用监听 8081。先启动服务，确认该端口对应测试库。
3. 在仓库根目录运行以下命令，`--port` 填应用端口。

```powershell
python tests/run_tests.py --port 8081
```

| `--suite` 选项 | 验收范围 |
| --- | --- |
| `multi_shop` | 店铺申请和并发审核、跨店权限、禁止自购、平台监管 |
| `inventory` | 图片、商品编辑冲突、补货去重、预占与退款流水 |
| `checkout` | 地址版本、购物车隔离、跨店拆单、重试、订单快照和缺货并发 |
| `fulfillment` | 整组支付与取消、分店发货、确认收货及退款互斥 |
| `concurrent_purchase` | 两名顾客同时抢最后一件商品，预期一个 HTTP 200、一个 409，库存为 0 |
| `admin` | 平台权限、组合筛选、分页、并发监管、原因可见性、旧页面冲突、入驻及分类日志 |
| `returns` | 跨店整单退货、撤销重提、过期审核、重复验收、默认地址隔离与快照、缺失地址补录、双方补证、裁决执行、商家签收复核和按店统计 |
| `overview` | 概览权限与缓存、跨店隔离、可发货队列、退款与验收、商品主状态、净销售额排名、近期日志、重复加购与账户切换 |
| `events` | SSE 握手与心跳、匿名目录、角色与店铺隔离、审批、库存预占与释放、购物车、售后、异常回滚、重复请求及切换账号断开 |
| `conversations` | 双客服角色与店铺隔离、关联订单及商品快照、并发首发与重试、已读进度、平台处理与重开、历史翻页和私有 SSE 通知 |

另可在仓库根目录运行 `node --test tests/frontend/live.test.cjs`。此组使用 Node.js 内置测试工具与模拟时钟，覆盖事件合并、读取失败重试、前后台切换、断线恢复及定时补查，无需启动服务或数据库。

单独验证售后、抢购、事件、双客服或额外等待 15 分钟核对自然超时可运行以下命令。双客服测试要求已完成 [13 号迁移](../database/migrations/13_conversations.sql) 或使用最新整库脚本初始化。

```powershell
python tests/run_tests.py --port 8081 --suite returns
python tests/run_tests.py --port 8081 --suite concurrent_purchase
python tests/run_tests.py --port 8081 --suite events
python tests/run_tests.py --port 8081 --suite conversations
python tests/run_tests.py --port 8081 --suite fulfillment --wait-expiry
```

默认依次执行十组，遇到失败退出并保留输出。默认不等待自然超时。运行后可用[只读对账脚本](../database/verification/verify_current_schema.sql)检查异常列。`integration/helpers.py` 封装会话、并发同步、顾客注册、开店与样例商品创建。
