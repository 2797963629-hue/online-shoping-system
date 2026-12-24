# 购go 压测摘要

**单应用通过两场万人在线 30 分钟混合负载测试。** 按需回查场的基础请求 P95 为 **10.29 ms**。独立抢购测试没有超卖，含排队的下单 P99 达 **22.05 秒**。

[完整报告](development/第19轮三场景验收报告.md) · [逐分钟数据](development/capacity-19b.json) · [失败记录与复核](#失败记录与复核) · [测试版本 f64780f](https://github.com/2797963629-hue/online-shoping-system/commit/f64780ff754a95a00949e8d9062a7337ccfb948c)

## 三场测试

第 19 轮使用阿里云杭州私网的两台 ECS，各 4 vCPU、8 GiB。服务机运行单个 Java 应用、MySQL、Redis 和代理。施压机运行两个 Node.js 进程。

A、B 各运行 30 分钟，分别重建测试库，计时前完成登录、预读并建立 1 万条 SSE 长连接。每人每分钟 6 次基础操作，合计 **1,000 RPS**，商品变更后的回查另计。每场完成 180 万次基础操作，其中加购 6 万次，固定 500 名顾客每分钟各模拟付款一次，共 1.5 万笔，平均约 **8.33 笔/秒**。两场零漏发、零断连，逐单和全库核验通过。

| 场景 | 实测结果 | 全场 P95 / P99 |
| --- | --- | --- |
| A · 精准过滤 | 回查 96,693 次，首轮相关的 239 人全部读到正确库存 | 基础 10.29 / 127.41 ms<br>回查 38.43 / 161.25 ms |
| B · 全员回查 | 回查 4,020,008 次，首轮覆盖 1 万人 | 基础 12.90 / 242.26 ms<br>回查 8.84 / 233.45 ms |
| C · 万人抢千件 | 成交并模拟付款 1,000 笔，售罄响应 9,000 次，库存归零 | 下单 21.52 / **22.05 秒** |

A、B 另各通过 3 分钟和 15 分钟测试。六场共 96 个分钟窗口，基础请求和回查分别满足 P95 ≤ 300 ms、P99 ≤ 1,000 ms。该门槛按两类请求汇总，未逐个接口验收。A 场 30 分钟测试的首轮更新中，从商家发起补货到相关顾客读到新库存，P95 为 3.51 秒，包含通知传播和客户端等待。

C 场不建万人 SSE。1 万人预连接后在 456 ms 内发完请求，代理最多同时转发 16 个，排队峰值 9,965 个。下单耗时计入排队和售罄响应，排除预连接和后续付款。三场均使用协议客户端，未验证万人浏览器渲染、公网访问、集中登录、万人同时付款、真实支付或多节点故障切换。

## 四项优化的实测对照

| 实现 | 对照条件与证据 | 变化与限制 |
| --- | --- | --- |
| [按当前页和详情过滤库存通知](../src/main/resources/static/assets/js/customer/product-catalog.js#L806-L838) | [第 19 轮](development/第19轮三场景验收报告.md#精准过滤的收益和代价)，以 B 场 30 分钟回查次数为基准 | A 场少回查 **97.59%**。顾客分布在 42 页，不能外推到所有人看同一商品的场景。两场回查内容和转发路径也有差异 |
| [本地缓存加 Redis](../src/main/java/cn/edu/shoppinglab/product/CatalogCache.java) | [第 9 轮](development/开发纪要.md#缓存对照和决策)，1,000 件商品、8 线程，每组 [6,336 次读取](development/capacity-9.json) | 相比仅用原本地缓存，目录 SQL 从 2,690 降至 897 条，少 **66.7%**。P95 从 19.62 降至 3.54 ms，P99 从 23.68 升至 25.56 ms |
| [复用锁定库存、批量写入](../src/main/java/cn/edu/shoppinglab/order/service/CheckoutService.java) | [同店购物车首次结算复测](development/开发纪要.md#71-商城商品分页与交易复核)，100 种商品，[交替复测](development/checkout-7.1.csv)每版 20 次 | 每次结算 SQL 从 712 降至 315 条，HTTP 耗时中位数从 194.82 降至 120.95 ms。单种商品未见稳定提速 |
| [商家订单分页](../src/main/java/cn/edu/shoppinglab/order/service/OrderQueryService.java) | [同店 1,000 单](development/开发纪要.md#商家查询实测)，旧版全量与新版首屏 20 单各测 100 次 | 未压缩响应体从 752,116 降至 15,136 字节，P95 从 373.44 降至 35.39 ms。只比较首屏 |

## 失败记录与复核

[前次双机 15 分钟场](development/第19轮双机验收报告.md)少完成 107 次基础操作和 2 笔模拟付款。[续测两次未通过](development/capacity-19b-failed.json)，一次因监控中断而停测，另一次第 11 分钟回查 P95 达 393.86 ms。保留[九场索引](development/capacity-19b-index.json)，失败场次单独记录。

在仓库根目录运行下列命令，按当时的验收标准离线核对[七场通过数据](development/capacity-19b.json)。

```sh
python -B tests/performance/verify_scenarios.py docs/development/capacity-19b.json
```

[项目首页](../README.md) · [交互图表（下载后打开）](development/capacity-19b.html) · [历轮容量对照](development/性能演进.md) · [双机复测步骤](../tests/performance/split-host.md#5-双机直接万人续测)
