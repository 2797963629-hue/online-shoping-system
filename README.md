# 购go · 多商家电商平台

[压测摘要](docs/performance.md) · [系统架构](#系统架构) · [交易时序](docs/design/transactions.md#一次跨店结算如何提交) · [快速启动](#快速启动) · [测试指南](tests/README.md) · [持续集成](https://github.com/2797963629-hue/online-shoping-system/actions/workflows/ci.yml)

顾客把两家店的商品放进同一个购物车，一次结算、整组模拟付款。系统按店铺拆单，各店独立发货和处理售后。一家店收到退款申请时，另一家店仍可正常履约。平台负责商家入驻、商品监管和争议裁决。

**Java 21 · Spring Boot 4 · MyBatis · MySQL 8.4 · Redis（可选） · SSE · 原生 JavaScript · Docker Compose**

## 实测表现

在阿里云杭州私网，**单个 Java 应用支撑 1 万个预登录会话和 1 万条 SSE 连接，持续 30 分钟**。两台 ECS 各 4 vCPU、8 GiB，一台运行应用、MySQL、Redis 和代理，另一台独立施压。

| 第 19 轮场景 | 业务结果 | 延迟口径 | P95 | P99 |
| --- | --- | --- | ---: | ---: |
| A · 按需回查 | 1,000 RPS，额外回查 96,693 次 | 基础请求 | **10.29 ms** | 127.41 ms |
| B · 全员回查 | 1,000 RPS，额外回查 4,020,008 次 | 基础请求 | **12.90 ms** | 242.26 ms |
| C · 单品抢购 | 万人抢千件，成交 1,000 笔，**零超卖** | 含排队和售罄的下单 | 21.52 秒 | **22.05 秒** |

A、B 各运行 30 分钟，各完成 180 万次基础请求，零漏发、零断连。其中固定 500 人每分钟各模拟付款一次，每场共 1.5 万笔。C 是独立的一次抢购，库存对账通过，排队仍长。未覆盖公网、集中登录、万人同时付款或真实资金交易。

**[查看优化对照与复核命令](docs/performance.md)** · [完整报告](docs/development/第19轮三场景验收报告.md) · [逐分钟数据](docs/development/capacity-19b.json) · [历轮结果与失败样本](docs/development/性能演进.md)

## 三端界面

**顾客商城**　筛选商品、快捷加购、跨店结算，在个人中心跟踪订单和售后。

[![商城首页，展示商品分类、库存、价格和加购入口](docs/images/storefront.png)](docs/images/storefront.png)

| 商家工作台 · 发货、退款与库存待办 | 平台管理端 · 入驻审核、经营统计与监管 |
| --- | --- |
| [![商家工作台和待处理订单](docs/images/merchant.png)](docs/images/merchant.png) | [![平台管理中心和入驻申请](docs/images/admin.png)](docs/images/admin.png) |

点击图片查看原图。截图来自独立演示库，加载了[可选的千件商品样例](database/demo/catalog/README.md)，并通过应用补货、重新上架、审批新店及创建模拟订单。首次启动只加载基础样例。

## 系统架构

![三个页面共用一个 Spring Boot 应用，商品可走两级缓存，交易写入 MySQL，提交后通过 SSE 通知页面。下方为独立施压机与单应用服务机。](docs/images/architecture.svg)

**一次跨店交易**　顾客提交请求号和确认价格 → 按商品编号加锁并复核库存 → 按店生成子订单并预占库存 → 整组模拟付款 → 各店独立履约。未付款的结算组在取消或超时关闭时释放预占。支付和物流均为模拟流程。

[结算事务时序图](docs/design/transactions.md#一次跨店结算如何提交) · [支付与取消的并发处理](docs/design/transactions.md#付款与履约) · [双店操作示例](docs/design/transactions.md#双店演示) · [独立的双节点故障演练](deploy/cluster.md)

## 四个工程问题

| 问题 | 实现与验证 |
| --- | --- |
| 重试会重复下单或扣库存吗？ | [结算服务](src/main/java/cn/edu/shoppinglab/order/service/CheckoutService.java)用顾客与请求号联合唯一约束识别重试，核对成交快照。订单、预占和流水同一事务提交，失败整组回滚。[逐单核验](database/verification/verify_order_stock.sql)从订单和售后结果反推库存变化。 |
| 热门商品反复查库怎么办？ | [目录缓存](src/main/java/cn/edu/shoppinglab/product/CatalogCache.java)合并同键请求，可选 JVM 本地缓存和 Redis 两级读取。事务提交后失效，交易价格与库存仍由 MySQL 校验。缓存对照中目录 SQL 减少 **66.7%**。 |
| 库存变更会让万人同时刷新吗？ | [服务端](src/main/java/cn/edu/shoppinglab/events/EventStreams.java)合并通知并分组错峰，[浏览器](src/main/resources/static/assets/js/customer/product-catalog.js)按当前页和详情筛选。上述 A 场比 B 场少回查 **97.59%**，收益取决于顾客浏览的商品分布。 |
| 大订单和长列表如何减少数据库往返？ | 复用已锁定的库存并批量写入，同店 100 种商品首次结算的 SQL 从 **712 条降至 315 条**。[商家查单](src/main/java/cn/edu/shoppinglab/order/service/OrderQueryService.java)先分页查订单头，再批量取明细。 |

各项数据来自不同对照实验。[实验条件、代价与代码位置](docs/performance.md#四项优化的实测对照) · [源码目录](docs/design/code-structure.md)

## 快速启动

**已有数据库或数据卷**请先停写、备份并[按版本迁移至 14](docs/guides/running.md#旧库升级)。保留原卷及原 `.env`。重建镜像不会自动迁移旧库。

**首次启动**需要 Docker 和 Compose v2。在仓库根目录打开 PowerShell，生成本地演示库配置并等待服务就绪。

```powershell
if (!(Test-Path -LiteralPath .env)) {
    "GOUGO_DEMO_PASSWORD=$([guid]::NewGuid().ToString('N'))",
    "GOUGO_ROOT_PASSWORD=$([guid]::NewGuid().ToString('N'))" |
        Set-Content -Encoding ascii -LiteralPath .env
}
docker compose up --build --detach --wait --wait-timeout 240
```

| 顾客 | 商家 | 管理员 |
| --- | --- | --- |
| [商城](http://127.0.0.1:18088/shop.html) · `buyer_lin` | [工作台](http://127.0.0.1:18088/merchant.html) · `shop_owner` | [管理中心](http://127.0.0.1:18088/admin.html) · `shop_admin` |

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。 运行 `docker compose down` 停止服务并保留数据卷。演示账号仅供本机使用。

[本机 Maven 与 MySQL 启动（端口 8080）](docs/guides/running.md#在本机使用-maven-和-mysql) · [三端操作与联动](docs/guides/running.md#三个入口) · [数据库说明](database/README.md) · [配置示例](.env.example)

### 可选的 Redis 商品缓存

普通启动直读数据库，`capacity` 配置默认使用本地缓存。要试用两级缓存，按[独立 Compose 示例](docs/guides/running.md#可选的-redis-商品缓存)启动。多个应用实例或外部任务同时写库时，关闭商品缓存并核对运行监控中的实际模式。

## 开发记录

[性能演进与原始报告](docs/development/性能演进.md) · [开发纪要](docs/development/开发纪要.md) · [项目路线图](docs/development/项目总体路线图.md) · [当前任务](docs/development/当前迭代任务书.md) · [需求与缺陷](docs/development/需求与缺陷清单.md) · [回退说明](docs/guides/rollback.md)
