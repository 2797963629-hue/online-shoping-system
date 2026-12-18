# 购go 7.3 实施计划

> 按项目 AGENTS.md 和用户指定的多 Agent 并行方式执行。各成员先以失败测试验证差距，再交接实现和回归证据。统筹统一提交与推送。

**目标**　验收一万登录顾客的组合订阅，量化超时关单是否需要引入消息队列。

**架构**　同一 SSE 连接复用目录分组和顾客索引。结算组仍由 MySQL 决定最终状态，单组独立事务。

**技术栈**　Java 21、Spring MVC、MyBatis、MySQL 8.4、原生 JavaScript、Node.js 24、Python。

**依据**　[设计与取舍](../specs/2026-12-18-storefront-design.md) · [本轮任务书](../../development/当前迭代任务书.md)

## 约束与审查重点

独立服务、临时库和合成数据。保留本机配置，不占用 8080 和 3306。禁止绕过认证或交易校验。按用户切换、混合主题、隐藏和恢复、窗口尾部回读、到期组争锁五类边界分别复核。单机分项结果只在实测环境内有效。

### GG-020 后端

- [x] 在 `src/test/java/cn/edu/shoppinglab/events/EventStreamsTest.java`、`tests/integration/test_events.py` 先验证原版本不支持组合订阅。测试两名顾客、同一顾客独立会话、多个标签和旧连接注销。
- [x] 修改 `src/main/java/cn/edu/shoppinglab/events/EventController.java` 和同目录 `EventStreams.java`。新 scope 为 `storefront`，参数 `expectedUserId` 只与当前顾客身份作相等比较。拒绝匿名、错误角色、缺失或不符的编号。公共和私有事件共享一个心跳与发送队列。
- [x] 用 `mvn -o -B verify` 和独立 HTTP 测试验证分帧、慢写、合帧、身份变化与回滚。旧四种订阅继续通过。

### GG-020 前端

- [x] 在 `tests/frontend` 补测试，先证明旧页面在登录后有两条流，单条多主题通知会丢失或误调度。
- [x] 修改 `src/main/resources/static/assets/js/common/ui.js` 及 `customer/product-catalog.js`、`customer/cart.js`、`customer/checkout.js`。一条订阅分开调度公开和私有刷新。改动同步更新静态资源版本。
- [x] 用 `node --test tests/frontend/*.test.cjs` 验证首次进入、断线、隐藏、恢复、换号。旧账号回包不得更新新账号，公共回查不得拖延私有更新。

### GG-020 负载验证

- [x] 在 `tests/performance/capacity.py`、`customer_load.cjs` 增加独立的 `--storefront` 场景，保留原场景。先验证现有脚本缺少组合场景。给计数、混合事件和尾批合并逻辑补离线测试。
- [x] 第 2 秒独立触发补货，首轮目录校验与后续回读分列。每次合并窗口只排一次，回查中到达的变更保留，按计划触发时间统计延迟，尾批必须结清。
- [x] 用隔离参数执行 `python -B tests/performance/capacity.py --customers --streams --storefront`。先进行小样本校验再到一万人。核对交易、心跳、分发、回查及正确性，失败时保留现场指标并说明瓶颈。

### GG-020 首轮结果引出的补充工作

- [x] 针对压测器在途名额耗尽，回归验证库存同为正数时只淘汰受影响的结果，跳过的公开广播保留最新版本。商品售罄、重新有货、在途加载、回滚和多件预占分别验证。维持相同压测参数。
- [x] 针对首次补货仍漏发回查的问题，用测试验证相邻批次分开发送、末次变更仍可达，并重跑万人场景。
- [x] 按独立审查结论，补充登录接口暂时故障、操作中换号、迟到的商品与地址回包、旧账号正在加购时切号等用例。
- [x] 对账失败时保留预期、实际和失败退出码，区分压测端漏发与数据库异常。

### GG-008 关单与交付

- [x] 在 `tests/performance/expiry_backlog.py` 以真实下单生成 300 组同时到期样本。只调整测试组截止时间，记录积压、从到期到状态日志写入的时间和库存归还。先测 7.2 基线。
- [x] 若多批等待明显，在 `PaymentTimeoutSchedulerTest.java` 证明旧版每轮只取 100 组。改 `PaymentTimeoutScheduler.java` 为每轮最多 5 批，单批不足或出现异常时停止连续读取，后续轮次仍可重试。保留 5 秒固定间隔。以争锁复核、失败重试、上限和库存流水约束实现。
- [x] 复测同等样本，比较积压和恢复成本，记录是否采用 RabbitMQ 及重评条件。执行 `tests/run_tests.py`、`tests/integration/test_payment_expiry.py` 与 `tests/verify_database.py` 的隔离回归。
- [x] 统筹审查全部变更，分范围提交，更新清单和纪要，运行 `python -B tests/check_planning.py`，推送并核对远端与 GitHub Actions。
