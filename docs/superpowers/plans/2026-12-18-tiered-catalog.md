# 购go第九轮实施计划

> 使用用户指定的多对话＋多智能体方式执行，前后端负责对话拆分互不重叠文件，统筹负责验收和提交。

**目标**　顾客从详情进店，商家分页经营，管理员监管并观察缓存。用真实 Redis 验证 L1 缩容与故障恢复。
**架构**　保留本机快速读与数据库交易边界，增加可选 Redis 中间层和管理员只读指标。按同负载比较。
**技术栈**　Java 21、Spring Boot、MyBatis、MySQL、Redis、原生 JS、Node 和 Python。
**设计**　[冻结接口与范围](../specs/2026-12-18-tiered-catalog-design.md)

## GG-029 缓存与故障

- [x] 后端在 src/test/java 先验证四种模式、同键合并、事务绕过、失效、超时和权限。先见失败，再在 product、operations 和 pom.xml 接入客户端和计数。使用临时副本 mvn verify。
- [x] 前端在 tests/frontend 验证缓存接口异常、账号变化后清理，再写入 static 管理端。运行 Node 回归。
- [x] 统筹在 tests/performance 增加 cache_matrix 和 cache_fault。先用离线反例检测异常，再在独立环境测每种模式、停机、补货、支付及恢复。对照常规与缩小容量，按证据选默认。

## GG-015、GG-009 三端商店

- [x] 后端在 tests/integration 写商品详情、店内筛选和商家分页边界测试。更新 database 初始化及升级脚本、Mapper、控制器，验证旧商品、停业、下架与商家隔离。
- [x] 前端先测详情直接访问、进店、返回、切页和异常，再改 static 顾客、商家及管理端。保留购物和登录回跳，商品页不能隐式拉取整店。
- [x] 统筹用隔离实例独立核对三端及旧接口，检查真实浏览器与 HTTP 结果。

## GG-027、GG-028 实测与交付

- [ ] 增加 customer_load 分段计时、滑动峰值和长测对照。先验证旧版，再对照候选刷新节奏。复查单品争抢、连接等待及慢查询，按证据决策。
- [x] 运行 tests/run_tests.py、付款关单竞争、故障回滚及逐单核账。保留中止样本与环境边界。
- [ ] 统筹分范围提交。补全复测方法、开发纪要、清单和证据。python -B tests/check_planning.py 通过，核对 GitHub 远端和工作流。
