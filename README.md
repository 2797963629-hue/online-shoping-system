# 购go 多商家购物系统

购go 是用 Java 21、Spring Boot、MyBatis、MySQL 8.4 和原生 JavaScript 实现的多商家交易系统。顾客一次结算可生成多家店铺的子订单，整组模拟付款，各店分别发货、退款和处理退货。平台负责商家入驻、商品监管和售后争议。支付、物流均为演示流程。

**[逐轮开发纪要与实测数据](docs/development/开发纪要.md)** · [测试与故障复现](tests/README.md) · [持续集成](https://github.com/2797963629-hue/online-shoping-system/actions)

[项目总体路线图](docs/development/项目总体路线图.md) · [需求与缺陷清单](docs/development/需求与缺陷清单.md) · [当前迭代任务书](docs/development/当前迭代任务书.md)

| 关注的问题 | 实现与验证 |
| --- | --- |
| 并发重试如何避免重复成交 | [交易服务](src/main/java/cn/edu/shoppinglab/order/service/CheckoutService.java) 按顾客和请求号匹配成交快照，按商品编号加锁。预占写入失败时，验证整笔回滚及原请求恢复。 |
| 商家如何快速查单 | [订单查询](src/main/java/cn/edu/shoppinglab/order/mapper/OrderQueryMapper.java) 先查订单头，再批量取明细。1,000 单样本中，首屏 20 单返回 15,136 字节，50 页与全量接口逐单一致。 |
| 库存和流水同时少记怎么办 | [逐单核验](database/verification/verify_order_stock.sql) 从订单及售后结果独立推导应有的库存变更，输出店铺、订单、商品和差额依据。 |

## 高并发验证

第十至十三轮的[开发纪要](docs/development/开发纪要.md)和[容量决策](docs/development/容量决策与待议事项.md)分别说明测试结果、未过关的场次和后续待议问题。已提供[双节点部署及网关故障演练](deploy/cluster.md)，需独立的会话 Redis。普通单机启动方式保持不变。

**第十三轮交易结果**　[10,000 个账号争抢 1,000 件商品](docs/development/capacity-13.json)，客户端峰值 9,877 个请求在途。1,000 笔成交并完成模拟付款，9,000 次售罄，库存和金额对账一致。下单 P99 从 9.04 秒降到 8.33 秒，含售罄响应，未计登录、预连接和付款。每档每版只跑一次。

**第 19 轮 · 杭州双机私网万人持续 30 分钟通过**　[三场景报告](docs/development/第19轮三场景验收报告.md) · [交互图表（下载后打开）](docs/development/capacity-19b.html) · [七组逐分钟证据](docs/development/capacity-19b.json) · [失败场次](docs/development/capacity-19b-failed.json) · [前次 15 分钟未通过记录](docs/development/第19轮双机验收报告.md)

一台 4 核 8 GiB 应用服务机与一台同规格施压机。精准过滤、全员回查分别通过 3、15、30 分钟验收。两场 30 分钟各保持 10,000 个独立登录会话和 10,000 条 SSE 连接，完成 180 万次基础操作、15,000 笔模拟付款、60,000 次加购，零漏发和断连。精准过滤回查 96,693 次，全员回查 4,020,008 次。正式计时前完成注册与预读，固定 500 人循环付款。

万人争购 1,000 件单品，1,000 笔成交并模拟付款，9,000 次售罄，库存对账通过。计入排队的下单 P99 为 **22.05 秒**。未覆盖真实公网、万人同时付款或多节点。可在根目录运行 `python -B tests/performance/verify_scenarios.py docs/development/capacity-19b.json` 复核。

**第 18 轮 · 万人持续混合负载通过同机验收**　[成果与历史对照](docs/development/万人容量验收报告.md) · [交互图表（下载后打开）](docs/development/capacity-18.html) · [逐分钟数据](docs/development/capacity-18.json) · [GitHub 三档实测](https://github.com/2797963629-hue/online-shoping-system/actions/runs/50764345673)

GitHub Actions 上，[ff4eee1](https://github.com/2797963629-hue/online-shoping-system/commit/ff4eee16a30175d263a6956aeda53ac1e5f33311) 用独立 Linux 环境分别完成 3、15、30 分钟。最长一场保持 10,000 个登录会话和 10,000 条 SSE 连接，完成 1,800,000 次基础操作、4,036,712 次额外商品回查，含 15,000 笔模拟付款、60,000 次加购。基础 P95 / P99 为 3.89 / 8.73 ms。零漏发与断连，逐单及全库核验通过。

每人每分钟 6 次基础操作。注册、20,000 次预读与建连在正式计时前完成，施压端和服务同机。实际成交账户为固定的 500 人。第 18 轮未验收万人同秒成交、真实公网、跨机或多节点容量。此前 [Windows 内存保护](docs/development/capacity-13-storefront.json) 和 [Linux 漏发](https://github.com/2797963629-hue/online-shoping-system/actions/runs/50602867668) 等历史失败见报告。

**第九轮单机结果**　[三分钟对照和十五分钟中止记录](docs/development/capacity-9.json)包含不同运行结果。新版缩小本地缓存搭配 Redis，在 10,000 个独立登录会话与 SSE 连接下完成 180,000 次基础操作、342,502 次额外回查及 1,500 笔模拟付款。基础请求 P95 为 15.26 ms。补货至首次回查完成的 P99 为 4.37 秒。15 分钟扩展在约第 148 秒触发整机可用内存保护，尚不能承诺万人持续运行。缓存对照、适用条件和剩余问题见[开发纪要](docs/development/开发纪要.md)。

**第八轮单机实测**　[两次万人负载记录](docs/development/capacity-8.json)中首场触发整机内存保护，复跑在 10,000 个独立登录会话和同等数量的 SSE 连接下持续 180 秒。每秒计划发出 1,000 次基础请求，三分钟完成 180,000 次，P95 为 15.75 ms。另有 342,496 次目录回查，1,500 笔模拟付款全部对账。补货信号至首次回读 P99 达 6.41 秒。尚需异机长测和公网验证。

管理员登录后打开「运行监控」查看业务请求、慢 SQL、连接、堆内存和超时关单积压。[故障演练与复测](tests/README.md#第八轮-运行监控与故障演练)还覆盖临时应用重启和限量商品争抢。

7.3 在 [7.2 分项基线](tests/README.md#72-万人容量验收)上增加[登录商城混合负载与超时关单实验](tests/README.md#73-登录商城与关单积压)。同一顾客用一条 SSE 连接接收公开商品变化和个人消息。压测同时核对交易、目录通知触发的回读和库存。具体结果与限制见[开发纪要](docs/development/开发纪要.md)。模拟付款不涉及真实资金。

**7.3 单机实测**　[三次完整样本](docs/development/capacity-7.3.json)中前两次未通过，最终版在 10,000 个独立登录会话下完成 60 秒混合短测，成功处理 60,000 次基础请求（含 500 笔模拟付款）和 120,780 次额外回查。首次公开补货通知 P99 约 3.97 秒，另有客户端错峰时间。尚未验证跨机长期运行和万人同秒下单。

使用 JAR 时追加 `--spring.profiles.active=capacity`。使用 Compose 时可在启动前设置 `$env:GOUGO_PROFILE = 'capacity'`。该配置将 Tomcat 连接上限设为 12,500，需单独为堆、连接缓冲、数据库和系统预留内存。每个前台标签及其他 HTTP 请求都会占用连接，连接上限不等于用户容量。普通演示保持默认配置即可。

**使用边界**　商品缓存仅适合所有写入都经过同一个应用进程的场景。多实例或有外部写库任务时请显式设置 `--shop.catalog.cache-mode=off`，在管理员「运行监控 → 商品缓存」核对模式。仅设置旧参数 `cache-enabled=false` 无法覆盖显式模式。交易价格与库存仍由 MySQL 核验。

### 可选的 Redis 商品缓存

默认启动不连接 Redis。未指定模式时，普通配置直读数据库，`capacity` 使用本地缓存。可在 JAR 启动命令中追加以下参数，或一起使用 [Compose 基础文件](compose.yaml)和 [Redis 覆盖文件](compose.redis.yaml)。

| 参数 | 说明 |
| --- | --- |
| `--shop.catalog.cache-mode=tiered` | 本地命中直接返回，未命中查 Redis，最后读数据库。另可选 `off`、`local`、`redis`，其中 Redis 单层仍合并同键并发 |
| `--shop.catalog.page-limit=64 --shop.catalog.detail-limit=256` | 缩容实验。本地默认每个分页桶 256 条、详情桶 1,024 条，分类另有同页桶容量的限制。条数不代表字节数 |
| `--shop.catalog.redis.host=127.0.0.1 --shop.catalog.redis.port=6379` | 独立、可信网络内的缓存服务，用环境变量 `SHOP_CATALOG_REDIS_PASSWORD` 传入口令 |
| `--shop.catalog.redis.ttl-seconds=15` | Redis 有效期默认 15 秒。本地约 1.5 至 2 秒，变更提交后按可见性或库存失效 |

在下方快速启动所需的数据库变量就绪后，PowerShell 7 可启动独立的两级缓存演示。请为该项目使用空闲端口和新测试卷，保留同一终端的随机口令以便后续管理。

```powershell
$env:GOUGO_REDIS_PASSWORD = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:GOUGO_PORT = '18089'
docker compose -p gougo-tiered -f compose.yaml -f compose.redis.yaml up -d --build --wait
```

覆盖文件默认启用两级缓存，`GOUGO_CACHE_MODE`、`GOUGO_PAGE_LIMIT`、`GOUGO_DETAIL_LIMIT` 可调整。Redis 只在容器网络提供服务，限额 64 MiB，无持久化。应用每次启动生成新命名空间，旧键自行过期。连接池上限 16，借用等待上限 25 ms，连接和读超时分别为 80 ms。出现错误时绕过 Redis，冷却后由单个请求试探恢复。监控中两级计数自应用启动累计，业务指标看最近 60 秒。复测见[第九轮验收说明](tests/README.md#第九轮-缓存与回查)。

## 第十轮试用配置

Compose 对新卷按[业务表权限表](database/README.md)授权。旧卷升级时另核对授权，禁止直接拿共享账号套用专用账号的撤权脚本。数据库就绪检查包含商品详情两列。

设置 `GOUGO_GUARD_ENABLED=true` 可启用单实例来源限流。登录和注册分别按首次请求计一分钟，默认额度为 10 和 5，可通过 `GOUGO_LOGIN_LIMIT` 和 `GOUGO_REGISTER_LIMIT` 调整。JAR 对应 `shop.guard.enabled`、`shop.guard.login-per-minute` 和 `shop.guard.register-per-minute`。直接连接地址计数，不采用任意请求头。经过反向代理时须另评估共享出口和边缘限额。默认不开启，避免把本地所有测试账号合并成一个来源。[隔离验证与回退](tests/README.md#第十轮-访问保护与恢复验证)。

## 快速启动

**已有数据库或 Docker 数据卷的用户请先升级。** 第九轮新增商品介绍和规格两列。容器只在空卷执行初始化脚本，重建镜像不会迁移旧库。即使分类健康检查成功，旧库仍可能无法加载详情和商家商品。请先停写并备份，按[迁移清单](database/README.md)升级至 14，再启动新版应用。不要删除原卷。

若使用基础 Compose 且原库已完成 13，确认项目名、卷和备份后，可在 PowerShell 7 执行以下步骤。使用自定义项目名或覆盖文件时，所有命令都沿用旧环境对应选项。对照核验失败时保持应用停止。

```powershell
docker compose stop app
if ($LASTEXITCODE) { throw '无法确认应用已停止' }
docker compose up -d --wait db
if ($LASTEXITCODE) { throw '数据库未就绪' }
Get-Content -Raw -Encoding utf8 database/migrations/14_product_details.sql |
    docker compose exec -T db sh -ec 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --default-character-set=utf8mb4'
if ($LASTEXITCODE) { throw '迁移失败，检查原库与备份' }
python -B tests/verify_database.py --compose
if ($LASTEXITCODE) { throw '核验失败，暂勿启动应用' }
```

安装带 Compose v2 的 Docker 后，在仓库根目录执行下面的 PowerShell 命令。首次运行会在本地生成两组演示库口令，并在独立数据卷初始化样例库。保留数据卷时请同时保留 `.env`。已有配置可对照 [.env.example](.env.example) 补全。

```powershell
if (!(Test-Path -LiteralPath .env)) {
    "GOUGO_DEMO_PASSWORD=$([guid]::NewGuid().ToString('N'))",
    "GOUGO_ROOT_PASSWORD=$([guid]::NewGuid().ToString('N'))" |
        Set-Content -Encoding ascii -LiteralPath .env
}
docker compose up --build --detach --wait --wait-timeout 240
```

打开 [容器版商城](http://127.0.0.1:18088/shop.html)，用下表的演示账号登录。数据库不映射宿主机端口。用 `docker compose down` 停止并保留数据卷。下文的 8080 链接供本机 Maven 启动使用。

[商城首页](http://127.0.0.1:8080/shop.html) · [账号登录](http://127.0.0.1:8080/login.html) · [代码导航](docs/design/code-structure.md) · [本机运行与验证](docs/guides/local-development.md) · [交易设计及双店演示](docs/design/transactions.md) · [多商家开发方案](docs/development/多商家平台升级开发方案.docx)

购go 是平台品牌。演示店铺仍叫「日用小铺」，已有店铺和历史订单的名称保持原样。消息中心使用 13 号迁移，商品详情使用 14 号迁移，已有库无需重新导入样例。

## 目录导航

| 路径 | 内容 |
| --- | --- |
| `pom.xml`、`start.ps1` | Maven 工程入口与 PowerShell 启动脚本 |
| `src/main/java/cn/edu/shoppinglab` | Spring Boot 启动类及业务代码 |
| `src/main/resources` | 应用配置、MyBatis 映射与静态页面 |
| [database](database/README.md) | MySQL 初始化、版本迁移和只读核验 |
| [tests](tests/README.md) | 集成测试和统一运行入口 |
| `docs` | 设计、使用指南和开发记录 |
| `实验材料` | 本地课程要求、实验报告、截图和答辩材料，不上传 Git |

## 在本机使用 Maven 和 MySQL

1. 空实例运行 [整库脚本](database/init/shopping_lab_full.sql)。已有库先停写并备份，若已完成 13，执行 [14 商品详情](database/migrations/14_product_details.sql)。更早版本按[数据库说明](database/README.md)依次升级到 14。核对 `product_detail_columns=2` 及应用账号权限。
2. 在 DataGrip 中运行 [当前库核验](database/verification/verify_current_schema.sql)，确认表、视图和履约字段数量分别为 23、3、3，十项交易异常和四项客服异常均为 0。[逐单库存核验](database/verification/verify_order_stock.sql) 应返回空集。
3. 用 IntelliJ IDEA 打开仓库根目录的 [pom.xml](pom.xml)，选择 JDK 21。配置 `SHOP_DB_USER` 和 `SHOP_DB_PASSWORD` 后运行 `ShoppingLabApplication`。默认连接本机 MySQL 3306，其他地址可设置 `SHOP_DB_URL`。
4. 也可以在仓库根目录用 PowerShell 启动，按提示输入数据库账号和密码。服务启动后访问 [商品目录](http://127.0.0.1:8080/shop.html)。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
```

## 三个入口

样例网站口令均为 `ShopLab2026!`。用普通窗口、无痕窗口或不同浏览器分别登录各账号。

| 角色 | 入口 | 验收操作 |
| --- | --- | --- |
| 顾客 buyer_lin、buyer_zhou 或新注册账号 | [商城首页](http://127.0.0.1:8080/shop.html) · [个人中心](http://127.0.0.1:8080/profile.html) | 筛选有货商品、快捷加购、查询本人订单。在个人中心申请开店和查看进度。 |
| 平台管理员 shop_admin | [平台管理中心](http://127.0.0.1:8080/admin.html) | 从总览处理入驻和争议，查看店铺净销售额、商品监管和近期操作。 |
| 演示店主 shop_owner 或新获批顾客 | [商家工作台](http://127.0.0.1:8080/merchant.html) | 从待办查看可发货订单、待审退款、待验收退货和缺货商品。点「切换到顾客端」可到其他店购物。 |

## 商城分页

打开[商城首页](http://127.0.0.1:8080/shop.html)，在商品列表上方查看总数和当前页，底部可以点页码或直接跳页。每页 24 件，按**当前筛选下可见的商品数**计算。命中 100 件会有 5 页，最后一页 4 件。命中不超过 24 件时无需翻页。

搜索、分类、价格排序和「仅看有货」会回到第一页。默认有货优先，同价或相同库存状态按商品编号排序。页面通过 `GET /products/page` 和 `GET /products/categories` 取数，保留旧版 `GET /products` 供兼容。若仍显示旧页面，请确认访问的端口对应新版应用，重新构建并启动后端，让静态资源和接口一起更新。第九轮升级旧库需要执行 14 号迁移。

点击商品主图或标题可查看独立详情、介绍与规格，用「进店逛逛」进入本店筛选。商家在「商品管理」按编号、名称、状态筛选，每页 20 件。新建和编辑支持 2,000 字介绍、500 字规格，平台可在监管详情复核。

## 个人中心与咨询

[个人中心](http://127.0.0.1:8080/profile.html)默认打开「我的订单」，可以按状态或订单号筛选。左侧管理地址、查看资料和申请开店。店主的个人购物记录和店铺订单分开显示。店主和管理员都可从后台右上角「我的账户」查看当前身份。

- 想了解商品、物流或售后，在商品详情或订单卡片上点「联系商家」。对应店主从[顾客消息](http://127.0.0.1:8080/merchant.html#messages)回复。
- 遇到操作问题，在商城顶部点「联系客服」，或在订单详情点「联系平台客服」。平台管理员从[客服管理](http://127.0.0.1:8080/admin.html#messages)回复并标记已解决。
- 登录后可在[消息中心](http://127.0.0.1:8080/messages.html)继续两类会话。咨询不会发起退款、退货或争议申请，这些操作仍在订单中完成。

## 跨页面自动更新

在不同浏览器会话中分别登录顾客和商家。顾客提交订单并模拟付款后，商家的「本店订单」会自动更新。商家发货后，顾客能在原订单页看到物流单号。库存、购物车、售后和入驻审批也会同步。页面保留手动刷新入口，网络恢复或切回前台时会重新核对数据。

已有服务需要重新构建并启动一次以加载推送接口，无需数据库迁移。详见[实现与限制](docs/design/code-structure.md#实时更新)和[联动验收](docs/guides/local-development.md#实时更新验收)。

## 第五轮 · 售后与统计

[操作与验收指南](docs/development/after-sales.md) · [我的订单](http://127.0.0.1:8080/orders.html) · [店铺设置](http://127.0.0.1:8080/merchant.html#settings) · [退货验收](http://127.0.0.1:8080/merchant.html#returns) · [平台介入](http://127.0.0.1:8080/admin.html#disputes) · [销售统计](http://127.0.0.1:8080/admin.html#statistics)

未发货可申请直接退款。已发货或已完成订单先寄回，店主验收合格后整单退款并回补库存。商家拒绝后顾客可申请平台介入。管理员可以要求双方补充举证，裁定支持退货后系统自动提供商家预设的地址。退款沿用本地模拟，统计以店铺订单为单位。

## 平台监管与开发计划

[第四轮补充操作指南及后续范围](docs/development/admin-moderation.md) · [店铺管理](http://127.0.0.1:8080/admin.html#shops) · [商品监管](http://127.0.0.1:8080/admin.html#products) · [操作日志](http://127.0.0.1:8080/admin.html#logs)

售后按单店整单处理。新建议先登记到[需求与缺陷清单](docs/development/需求与缺陷清单.md)，本期交付范围以[当前迭代任务书](docs/development/当前迭代任务书.md)为准。原始 Word 方案与早期阶段计划保留用于查阅。

## 集成测试

先将独立测试库连接到测试服务。下面以应用端口 8081 为例，脚本会写入演示数据。详见[测试指南](tests/README.md)。

```powershell
python tests/run_tests.py --port 8081
```

[历史验收结果](docs/development/test-history.md) · [回退说明](docs/guides/rollback.md)
