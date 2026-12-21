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
| `operations` | 管理员权限、监控字段和计数范围、静态资源与 SSE 排除、组合连接生命周期 |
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
| `merchant_page` | 游标参数与店铺隔离、跨页多明细、翻页插入新订单、精查及可发货筛选 |
| `batch_checkout` | 100 种商品逆序并发、重试、保留未选行、释放库存及提交后通知 |
| `catalog_page` | 公开分类、可见性、筛选排序、0/1/24/25 件边界、跨页无重复遗漏、参数校验及旧接口兼容 |
| `cache_access` | 管理员专属的商品缓存指标、字段及响应缓存策略 |
| `storefront` | 店铺公开资料、店内分页、商品详情、可见性和隔离 |
| `merchant_products` | 商家商品分页、状态、编号搜索、描述与规格、平台监管 |

在仓库根目录执行 `mvn -B verify` 和 `node --test tests/frontend/*.test.cjs`。Java 21 测试覆盖游标精度、结算金额、幂等和写入行数。Node.js 24 测试覆盖实时事件合并、断线恢复、翻页与草稿、登录回跳和资源版本。两者均不依赖运行中的服务。

单独验证售后、抢购、事件、双客服或额外等待 15 分钟核对自然超时可运行以下命令。使用新版应用时，测试库须按[数据库说明](../database/README.md)升级至 14 或使用最新整库脚本初始化。

```powershell
python tests/run_tests.py --port 8081 --suite returns
python tests/run_tests.py --port 8081 --suite concurrent_purchase
python tests/run_tests.py --port 8081 --suite events
python tests/run_tests.py --port 8081 --suite conversations
python tests/run_tests.py --port 8081 --suite fulfillment --wait-expiry
```

默认依次执行 17 组，遇到失败即退出，默认不等待自然超时。单测商城可用 `--suite catalog_page`。

## 付款与超时争锁

以下测试需要独立的应用和 MySQL 8.4 实例。保留默认关单扫描任务，开启 Performance Schema，允许测试客户端读取 `data_locks` 并更新合成订单的到期时间。脚本通过实际的付款接口和定时任务观察到期前后、等锁跨过期限及重新扫描，检查两店的状态、付款、库存流水和通知。该脚本会提交测试数据。自然等待 15 分钟的命令另见上文。

```powershell
python -B tests/integration/test_payment_expiry.py --compose --port 18088 --isolated-test-db
```

本机独立实例可将 `--compose` 替换成 `--client-config C:\临时目录\client.cnf`，同时指定匹配的应用端口。配置文件仅供测试客户端使用，包含独立数据库的端口和账号信息，放在仓库外。如需指定 MySQL 客户端，可加 `--mysql` 和其可执行文件路径。

## 从空库复现故障

按[快速启动](../README.md#快速启动)创建独立 Compose 实例。下列示例使用默认端口。前两条覆盖正常业务和只读核验，第三条会创建并保留合成的正常订单，只能用于可丢弃的测试库。

```powershell
python tests/run_tests.py --port 18088
python tests/verify_database.py --compose
python tests/verify_database.py --compose --fault-test 18088 --isolated-test-db --fail-reservation
```

- `--fault-test` 创建已批准的两件商品直接退款，在同一连接的事务内同步减库存、删除回补流水，核对前、故障中、回滚后三次结果。随时可中止未提交的交易。若本机有完整 Git 历史，可加 `--compare-old` 并列运行 `161bee5` 的旧脚本。
- `--fail-reservation` 在测试库额外创建仅匹配本次商品的触发器，令最后一条预占失败。脚本在 `finally` 移除触发器，验证重试。此项需要 DDL 权限，服务日志中会出现一笔预期的 HTTP 500。若进程被强制终止，丢弃该测试卷再重新初始化。
- 正常核验要求结构为 23 / 3 / 3、两项详情字段齐备、14 项计数全零、逐单核验空集。故障中应只命中指定商品。任何不符均返回非零退出码。
- 本机独立 MySQL 使用 `--client-config C:\临时目录\client.cnf` 替换 `--compose`。文件在仓库外，包含 `[client]` 段的 `user`、`password` 和 `port`，客户端强制连接 127.0.0.1。若 mysql 不在 PATH 中，再加 `--mysql` 指定可执行文件。

## 独立性能复测

### 第 18 轮复核方法

工作流在隔离的 Linux runner 内先注册 10000 个不同账号。预读开启时，每个账号完成 1 次身份读取及 1 次带分类分页读取，20,000 次额外操作单独核验。首位顾客 SSE 就绪后，其余连接按全局每 30 毫秒 20 条建立，全部就绪后才开始正式窗口，失败不重试。工作流配置如下。应用使用容量模式与两级缓存，CI 的 Hikari 连接池上限为 20，G1 暂停目标为 40 ms。

```text
GOUGO_LOAD_WORKERS=2
GOUGO_LOAD_SOCKETS=384
GOUGO_LOAD_LIMIT=4096
GOUGO_WARM_READS=1
```

从 GitHub 公开运行下载证据时，将 RUN_ID 换成同一次包含三档的运行编号。导出路径必须是新文件。无需令牌，公共 API 不可达或限额用完时可先运行本地核验，联网核验失败不得标为已复核。

```shell
python -B tests/performance/verify_capacity_release.py --export-run RUN_ID proof.json
python -B tests/performance/verify_capacity_release.py proof.json
python -B tests/performance/verify_capacity_release.py proof.json --online
python -B tests/performance/render_capacity_report.py proof.json report.html
```

只接受三档全部成功且归属于同一提交的记录。离线脚本核对分钟、各类计数、交易、库存、连接与步骤，无法凭汇总重建每次请求或每个订单。在线模式另外核对公开任务、来源提交、关键步骤与汇总注解。全库检查由独立的 verify_database.py 执行，单独核对其步骤结论。HTML 仅从已通过离线核验的 JSON 生成，图表不依赖网络。

### 第十一轮 长连接与数据库采样

[隔离压测工作流](../.github/workflows/capacity.yml) 在开发分支仅随工作流文件变更自动并行检查 180、900 和 1800 秒，也可在 Actions 手动选择其中一档。Linux 持续负载配置使用默认 50 ms 调度，JVM 初始堆 1024 MiB、上限 2048 MiB、两个 JIT 编译线程。与 28 ms 小堆试验分开报告。第 15 轮 CI 对照采用两个进程，合计 384 条 HTTP 连接，2048 个请求在途。第 18 轮另测预读版，将在途上限调至 4096，设置 GOUGO_WARM_READS=1 并用 strict_evidence.py --warm-reads 核实额外的一万次身份查询和一万次分类分页查询，不计入正式窗口。命令行也可用 GOUGO_LOAD_WORKERS（1、2、4）、GOUGO_LOAD_SOCKETS、GOUGO_LOAD_LIMIT 指定，默认仍为 1、192、384。进程间静态分配额度，单分片超过预算照常判失败。使用一次性 Linux runner 上的回环地址、专用非默认端口、随机口令与空卷。压测端和服务同机。仅完整通过逐分钟和对账校验的数字可写入摘要。

先按下节准备独立环境。[双机预检](performance/split-host.md)适用于独立 Linux 负载机。同机测试须单独标出，保留 320 MiB 保护。容量模式的 Tomcat NIO 和 Servlet 响应缓冲均为 2048，普通模式不变。公开广播等待默认 50 ms，容量模式可用 `--shop.events.catalog-delay-ms=28` 试验，边界 25–50 ms。间隔缩短可能提高回查峰值，比较滑动一秒请求数和补货至首次正确回查 P99。使用第九轮的多级缓存参数，记录 Redis 错误与回退。

在服务机的独立 MySQL 8.4 实例执行以下采样。使用恢复演练同格式的本地 root 临时配置，保留 Performance Schema。开始前和注册结束时可各存一份快照，命名区分开。与第八轮的 watch 及压测端 ready 时间对齐。使用 Python 3 和 UTF-8 终端。

```sh
python -B tests/performance/db_cost.py --mysql "$MYSQL" --client-config "$CNF" --isolated-test-db > before.json
# 独立终端执行负载。计时完成时再读一次
python -B tests/performance/db_cost.py --mysql "$MYSQL" --client-config "$CNF" --isolated-test-db --before before.json > delta.json
```

按语句摘要报告常规读写，未覆盖 WITH 和事务控制。累计 SQL 时间包含等待且可并行，不能直接当作请求耗时。InnoDB 行锁为全实例增量，表锁另计。连接池瞬时采样可能错过短等待。原始采样不入库。

### 7.2 万人容量验收

[capacity.py](performance/capacity.py) 默认使用本机 HTTP 端口，仅隔离顾客负载可按[双机预检](performance/split-host.md)验证后指定私网应用地址，需 Node.js 24、Python 3.10+、MySQL 8.4 客户端及可丢弃的独立库。拒绝应用 8080 和数据库 3306。先确认客户端配置和应用指向同一新建实例，启用 Performance Schema。合成商品含图片，测试结束按批次移除；新建账号、商家、购物车和交易保留用于对账。完成后停用整套测试环境。切勿使用日常库或复用正在接收业务流量的实例。

应用先按上文配置独立库，打包时排除本地私有配置。示例用相同的处理器数和堆上限对照新旧版本，实际可用内存不足时应降低用户数。大规模连接还需要足够的文件描述符、临时端口和系统内存。先跑小样本；只有在确认资源充足时再跑万人场景。负载发生器和应用同机也会争用内存与处理器。正式测量请尽量把不同阶段分开运行。

```powershell
# 在干净的测试副本构建。下列服务需保持运行。
mvn -B verify
java -Xms64m -Xmx1536m -XX:ActiveProcessorCount=6 -jar target/shopping-lab-0.1.0.jar --server.address=127.0.0.1 --server.port=18121 --spring.profiles.active=capacity
```

在仓库根目录的另一窗口操作，按需设置 `--mysql` 指向客户端。命令独立运行，测量时只运行一个负载场景。

```powershell
$options = @('--port','18121','--client-config','C:\临时目录\client.cnf','--isolated-test-db')
python -B tests/performance/capacity.py @options --users 200 --rps 20 --seconds 20 --streams
python -B tests/performance/capacity.py @options
python -B tests/performance/capacity.py @options --streams
python -B tests/performance/capacity.py @options --streams --burst --combined
python -B tests/performance/capacity.py @options --users 20 --rps 2 --customers
python -B tests/performance/capacity.py @options --customers
python -B tests/performance/capacity.py @options --customers --streams
python -B tests/verify_database.py --client-config C:\临时目录\client.cnf
```

- 默认用 10,000 个逻辑访客定速发送 1,000 请求/秒，持续 60 秒。50% 访问分页列表，30% 查看 100 个热门商品，20% 读取分类。按每次请求的计划开始时间计算延迟，包含调度和排队。HTTP 使用连接池。核对商品编号、总数、顺序和分类。性能结果按成功样本统计，同时披露错误和未发出请求。未通过门槛时脚本以非零退出。
- `--streams` 额外给每位匿名访客建立真实 SSE。每 150 ms 建立一批 100 条，全部收到握手才开始计时。期间通过独立商家接口补货一次，每条连接须收到心跳和变更。推送耗时从发出补货触发信号起算。压测器采样检测可用内存低于 320 MiB 时中止公开场景，这无法替代宿主机资源监控。
- `--burst --combined` 在上述广播后每个访客按约 0.12–2.92 秒的分散时机，用一次请求同时获取分页数据和全站可见分类。去掉 `--combined` 可对照原有两次请求的峰值。额外校验回读成功率和 P99。峰值为按测量起点对齐的单秒完成量，不代表持续吞吐量。
- `--customers` 逐批调用真实注册接口准备独立会话和收货地址，不更改密码哈希强度。准备计时单列。每个会话每 10 秒发送一次请求，共 6 次，校验身份和购物车。每 20 人中 4 人加购并回查、1 人直接下单并模拟付款。按本批独有商品核对买家、付款、预占、库存和购物车。默认不启用 SSE。加 `--streams` 时，每个登录会话额外订阅一条私有连接。验证握手、心跳、每个会话应收到的购物车和订单事件数，并统计缺失、多收和断开。该场景未叠加公开目录订阅。包含写入的步骤有先后依赖。人数须为 20 的倍数且 `--rps` 等于人数的十分之一。
- 读请求成功率目标至少 99.9%，返回内容错误为 0。混合场景要求零失败并通过数据库对账。两类场景均要求整体 P95 不超过 300 ms、P99 不超过 1 s。脚本不下载页面图片或执行浏览器渲染，不覆盖 TLS、公网、外部支付、跨节点一致性与长时间运行。
- 复测 7.1 时，保留本版测试脚本，切换到 `07858f3` 构建的应用，省略 `--spring.profiles.active=capacity`。对照当前版本直查时加 `--shop.catalog.cache-mode=off`。相同数据和请求组合下交替复测，记录堆上限、预热、延迟、错误、数据库检查行数及机器负载。不要在资源紧张的机器上强行建立超出基线能力的连接。

### 7.3 登录商城与关单积压

复用上节隔离环境与 `$options`，使用新建的专用测试库。7.3 万人对照使用 `java -XX:+UseG1GC -XX:MaxGCPauseMillis=100 -Xms64m -Xmx1280m -XX:ActiveProcessorCount=6` 启动同一 JAR，保留上节独立端口和 `capacity` 参数。测试会创建账号、店铺和交易记录。关单实验会改动本批测试订单的截止时间。禁止在接收业务流量或其他写入的实例运行。不同场景分时运行，避免其他订单到期造成无关通知。

```powershell
node --test tests/frontend/*.test.cjs tests/performance/*.test.cjs
python -B tests/run_tests.py --port 18121 --suite events
python -B tests/performance/expiry_backlog.py @options --groups 300
python -B tests/performance/capacity.py @options --customers --streams --storefront --users 200 --rps 20
python -B tests/performance/capacity.py @options --customers --streams --storefront
```

**登录商城**　先注册独立账号，每人以自己的 Cookie 和预期顾客编号打开一条组合 SSE。握手后按上节登录模型发送六轮基础请求。第 2 秒测试商家给关键词范围内的指定商品补货，要求每个订阅者在下单阶段前收到通知并完成回读。商品库存从 1 变成 2，不改变排序。交易商品单独核账。

每次库存预占还会引发目录通知。旧版按 120–2,919 ms、候选按 120–599 ms 错峰调度合并通知，回读时同时核对分页、分类和商品顺序。每人还须成功处理下单阶段的目录变化。记录目录事件数、合并回查次数及尾批。以计划发出时刻为起点，基础与额外回读分别要求 P95 ≤ 300 ms、P99 ≤ 1 s。定时等待单独看待，计时包括压测端排队。所有请求须成功，心跳齐全，零断开，私有主题数及数据库对账一致。身份隔离另由 HTTP 多会话测试验证。模拟的是协议和首页的目录刷新，不含所有页面的私有附加请求、渲染和图片传输。

**如何读结果**　`overall.count` 是成功完成的基础请求数，`catalog.batches` 是计划回读批数，`refresh.count` 是成功回读数。命令行默认两类请求共享 192 个 HTTP 连接和 384 个在途名额。第 18 轮预读版工作流改为合计 384 条连接和 4096 个在途名额，两个进程静态平分。超过名额的 `*-dropped` 表示发出前漏掉的请求，验收失败。技术错误、校验失败和验收项均可计入 `errors`。检查最后的 `reconciliation` 及退出码，对应数组依次列出有付款与预占匹配的买家数、付款组数、预占记录数、剩余库存、购物车行数。目录 SQL 统计限于脚本匹配的公开商品视图查询。复测失败批次请换独立库，避免遗留未付订单在下一次测量中到期。

**关单对照**　同样的脚本先测基线 `cbeecb8`，再测当前版本。通过 HTTP 下单，核对当前实例的临时账号，只为这些结算组设置共同截止时间。按数据库时钟统计到期至状态日志写入的分位数，每约 100 ms 采样已提交的剩余组数。300 组目标是 10 秒内清空，逐单核对预占、释放、超时状态和零付款。用 `--lead 8` 可在打印 `armed` 后单独停下测试应用，保持隔离 MySQL 运行，到期后重启同一测试应用，验证积压自动恢复。采样包含停机和重启等待，超过目标会返回非零状态。

### 第八轮 运行监控与故障演练

[设计与阈值](../docs/superpowers/specs/2026-12-18-operations-design.md) · [实测样本](../docs/development/capacity-8.json)

先按 7.2 和 7.3 准备隔离环境、`$options` 和容量配置。将 `$options` 的应用端口和客户端配置改成对应的独立实例。以下命令分场景执行。每次正式容量测试使用新库。浏览器验收与故障演练使用另一套临时实例，避免污染流量和采样窗口。脚本会写入模拟交易，请确认客户端配置只指向本地临时 MySQL，使用随机口令并保留 Python 断言。运行后停用临时实例并丢弃测试库。

**监控与权限**　执行离线回归和 HTTP 套件。在管理员后台打开「运行监控」。采样接口是 `GET /api/admin/operations`，接收当前会话和可选的 `X-Expected-User`。未登录返回 401，身份不匹配或非管理员返回 403。页面每 10 秒刷新，离开、隐藏或身份失效后清空。管理员页面刷新失败应标记过期，权限失效时不能保留旧读数。

```powershell
python -B -m unittest discover -s tests/performance -p "test_*.py"
node --test tests/frontend/*.test.cjs tests/performance/*.test.cjs
python -B tests/run_tests.py --port 18121 --suite operations
```

**热点争抢**　每档独立建店、商品、顾客和地址。核实 SQL 与 HTTP 指向同一库后，用同步起跑的线程请求同一商品，完成预占对账后再模拟付款。发送跨度是客户端最早与最晚发起请求之差，响应分位数包含缺货。行锁次数与累计等待是本次抢购区间的实例级差值。检查缺货、其他冲突、超时和错误的分类，两个对账阶段及最终退出码都要通过。

```powershell
python -B tests/performance/hot_product.py @options --users 20 --stock 3
python -B tests/performance/hot_product.py @options --users 100 --stock 10
python -B tests/performance/hot_product.py @options --users 300 --stock 30
```

**第十三轮单品争抢**　另备全新的非默认端口测试库、恢复演练同格式的临时 MySQL 8.4 客户端配置、Node 24 和容量模式应用。测试时关闭来源限流，目录缓存关闭，数据库仅供一个应用使用。内存和可用 TCP 端口必须能支持目标规模。不可在日常库、共用环境或生产执行。每档独立商品，按下列顺序进行，失败先核查输出。

```powershell
$options = @('--port', '18213', '--mysql', $mysql, '--client-config', $cnf, '--isolated-test-db')
foreach ($count in 300, 1000, 3000, 10000) {
    python -B tests/performance/hot_product.py @options --preconnect --users $count --stock ($count / 10)
    if ($LASTEXITCODE) { throw '争抢或交易核验失败' }
}
python -B tests/verify_database.py --mysql $mysql --client-config $cnf
```

- 每用户分别注册并创建收货地址。准备及付款复用工作线程的连接，每次显式携带相应 Cookie。Node 通过进程内管道接收请求，订单每人一条预连接，每 100 ms 最多建 80 条。统一起跑后分批让出事件循环以便接收响应。一次请求只尝试一次。
- `launched` 是发起数，`sent` 是客户端写完数。预连接模式下 `send_span_ms` 按写完时间计算，`launch_span_ms` 按调用开始时间计算。`peak_in_flight` 从客户端写完请求到读完响应或失败，Python 按原始区间交叉核验。该值不能推断服务器同时在执行多少条 SQL。
- `p95_ms`、`p99_ms` 从每次请求发起计时，`end_to_end_p99_ms` 从统一起跑计时，均仅涵盖已发送请求，包含售罄，未包含账号准备和事后付款。预连接失败、超时、冲突与技术错误不能计入售罄。`passed` 是请求结果和交易正确性判定，须另看发完跨度、实际在途及端到端延迟评估性能。不要将混合负载的响应分位数与单品瞬时争抢直接对比。
- [双实例与网关切换](../deploy/cluster.md)单独验证会话、通知、定时任务和故障恢复。热品单机结果不代表双节点同时压测。

**故障与恢复**　锁演练先生成独立结算组，设置共同到期时间，在另一连接持有首组行锁，记录首次发现、最老积压达到 10 秒及解除后的清空时间。检查 MySQL 确有等待、公开商品查询连续成功、逐组关单与库存仅释放一次。先确认没有其他待到期样本。探针约每 200 毫秒查询一次，管理员界面有自己的刷新周期。

```powershell
python -B tests/performance/operations_probe.py @options --mode lock --groups 20
python -B tests/performance/operations_probe.py @options --mode restart --seconds 110
```

重启演练需要两个终端。探针先建立一笔已付款订单。看到第一条 `up` 后在另一个终端停掉**本次启动的临时应用**，保持临时数据库运行。看到 `down` 后用相同端口、配置和 JAR 重新启动它。探针本身不会停服务。观察中断从首次失败算到首次成功，另查启动时间、旧会话失效、新管理员会话、同库标记、已付款订单及预占流水。客户端有探测间隔和超时，结果包含人工启动等待。

**三分钟组合负载**　沿用 7.3 的独立登录会话与真实 SSE。把 60 秒模型重复三次，每分钟每人发起 6 次基础操作，购物车数量按分钟累积。首条命令为小样，第二条为万人测试。若要复现运行读数，在正式测量输出 `ready` 等于人数后，在另一终端启动第三条命令。它会额外登录一个管理员，约每 5 秒取样，不占用顾客名额。

```powershell
python -B tests/performance/capacity.py @options --customers --streams --storefront --users 200 --rps 20 --seconds 180
python -B tests/performance/capacity.py @options --customers --streams --storefront --seconds 180
python -B tests/performance/operations_probe.py @options --mode watch --seconds 185
```

本轮首场沿用 7.3 的 1,280 MiB 堆，触发可用内存保护。复跑把启动命令的 `-Xmx1280m` 改成 `-Xmx1152m`，加 `-Xlog:gc`。在专用压测终端执行万人命令前设置 `$env:NODE_OPTIONS = '--max-old-space-size=320 --max-semi-space-size=8'`，测试后关闭该终端。两场均保留 320 MiB 整机可用内存保护。具体内存配置不能直接照搬到生产环境。

- 每分钟及全程分别核对基础请求和回查的 P95、P99（毫秒），沿用 7.3 门槛。按计划发起时间分桶，超出窗口的尾批计入最后一分钟。另查心跳、通知、断开数、逐笔订单摘要、预占、剩余库存及购物车。需同时检查驱动结果、`reconciliation.passed` 和命令退出码。
- `push` 从驱动发出补货信号计至收到通知，`restockToRead` 计至各会话首次完成目录回读，`restockToStock` 只取该次回读页面实际包含补货商品并核实库存已更新的子集。这三项从信号发出开始，包含商家请求和相应排队时间。后两项还包括客户端错峰等待，均不含浏览器绘制。
- CI 自动运行离线用例、权限、交易、到期竞争及回滚。万人实测、持锁和重启需专用环境，CI 绿色仅表示自动回归通过。

### 第十轮 访问保护与恢复验证

只在全新的独立测试实例运行。对应用启用 `--shop.guard.enabled=true --shop.guard.login-per-minute=2 --shop.guard.register-per-minute=2`，运行 `python -B tests/integration/test_access_limits.py --port 18210`。用例分别检查两种接口、重试时间、伪造转发头不会改变预算。随后关闭测试限额再做批量造数。CI 在普通回归后单独重建受限实例。

恢复演练使用两个本机 MySQL 8.4，端口不同且均非 3306。源实例仅有已停写的 shopping_lab 和系统库，目标仅有系统库。使用隔离的管理账号，分别提供工作区外的 [client] 文件，显式写出 host=127.0.0.1、port、user、password。运行前核对主机与端口。失败后保留目标供检查，不复用已创建的库。

```powershell
python -B tests/performance/restore_probe.py --source-config $source --target-config $target --mysql $mysql --mysqldump $dump --isolated-test-db
```

工具使用内存中的逻辑备份，核对实例标识、23 张表行数、交易总额和逐单流水。只用于可信的中小测试集，不能替代加密、异地保存的日常备份。回退时先停写，保留当前数据和账号权限，在副本核验旧应用的读写、补齐增量后才切换连接。详见[回退指南](../docs/guides/rollback.md)。

### 第九轮 缓存与回查

使用已升级到 14 的隔离 MySQL 8.4 实例。只在本机、非 8080 / 3306、可丢弃的数据上运行以下命令。`$options` 沿用 7.2 的 `--port`、`--client-config`、`--isolated-test-db`，MySQL 客户端配置在 `[client]` 段写明独立端口。将 mysql 加入 PATH 或用 `--mysql` 指定。应用与命令指向同一份隔离库。禁止在真实库上运行。不要同时操作同一实例，付款与关单竞争会检查全站目录有没有提前通知。

1. 按[启动说明](../README.md#可选的-redis-商品缓存)每次只启动一个应用。分别指定 `off`、`local`、`redis` 和 `tiered`，常规容量用 256 / 1,024。再对 local 和 tiered 各重启一次，设 64 / 256。以下为两条示例，模式和容量必须与对应的应用一致。

```powershell
python -B tests/performance/cache_matrix.py @options --expect-mode local
python -B tests/performance/cache_matrix.py @options --expect-mode tiered --page-limit 64 --detail-limit 256
```

每种模式均用 1,000 件可见商品、8 个线程、128 个分页条件、640 个商品详情和分类，连续三轮各 2,112 次请求，轮间等待 2.1 秒。冷启动也计入。先核对 `responses_ok` 和 `valid_run`，再比较相同负载下 `cache.dbLoads`、`db_queries`、`rows_examined` 和分位数。一次回源可执行多条 SQL。缓存直接命中比例按 (L1 命中 + L2 命中) / 请求总数计算，并发合并单列。Redis 错误或零命中的 Redis 样本不得作为健康配置比较。脚本会清理自建商品，强制中断后请重建测试库。

2. 启动 tiered 与专属 Redis，运行以下命令。看到 `stop_requested` 后只停止测试 Redis，看到 `start_requested` 再用相同配置启动。程序不会管理服务。断线期间创建一笔 2.50 元模拟付款，保留验收记录，余量 1。`detected_ms` 和 `recovered_ms` 包括人工停启及轮询等待，不能当作单次请求耗时。

```powershell
python -B tests/performance/cache_fault.py @options --timeout 150
python -B tests/integration/test_cache_access.py --port 18121 --expect online
```

3. 按第八轮组合负载准备新的独立库。对照时每次重建，旧节奏显式传 `--stagger legacy`，候选为 `--stagger candidate`。每轮单独监控内存，保留 320 MiB 保护线。将 180 改为 900 可做 15 分钟扩展测试，1800 是单段 30 分钟，每分钟需独立达标。半小时仅将测试商品初始库存加倍以满足 15000 笔订单，必须剩余 5000 件。内存保护中止时记录 `minFree`（MiB）和 `elapsed_seconds`，正式计时前中止则耗时为 `null`。按失败样本保存并另做逐单核验，不要在内存不足的机器上反复加压。

```powershell
python -B tests/performance/capacity.py @options --customers --streams --storefront --seconds 180 --stagger legacy
python -B tests/performance/capacity.py @options --customers --streams --storefront --seconds 180 --stagger candidate
```

`pushToStart` 从接收通知计至 Node HTTP 请求完成写出，含客户端错峰和排队。`startToRead` 计至首次回查响应完成。`refreshPeak1s` 按实际写出时刻统计滑动一秒内所有、首轮及后续回查峰值，各自峰值出现时间可能不同。分段 P99 不能相加得到全程 P99。热品抢购和其他写入应串行；采样前后在独立库对照 MySQL `events_statements_summary_by_digest` 的执行时间与锁等待增量，避免把全局计数误作单个请求用时。

### 7.1 商品查询、交替结算与库存竞争

准备可丢弃的独立库，允许测试客户端读 Performance Schema 汇总并写合成样本。不要对日常实例执行。实际端口和文件路径按隔离环境替换，所有应用均绑定本机。下列命令在仓库根目录用本版脚本执行。

```powershell
$config = 'C:\临时目录\client.cnf'
python -B tests/performance/catalog_probe.py --port 18093 --client-config $config --isolated-test-db
python -B tests/performance/compare_checkout.py --old-port 18089 --new-port 18091 --client-config $config --isolated-test-db
python -B tests/performance/orders.py --port 18093 --isolated-test-db --race-only
```

1. 商品对照只需一份新版应用。脚本从仓库样图构建 103 和 1,003 件样本，各有 3 件不可见。可用 `--size 1000` 只跑大样本，或加 `--baseline-port 18091` 从同库旧版读取全量接口。逐页核对筛选和排序，分别输出未压缩 JSON、图片、详情访问和 SQL 成本。正常结束或断言失败时按专属标识清理样本，不重置自增编号。强制中断后请重建隔离库。
2. 结算对照需要两个应用，分别从 `161bee5` 和 `401aaaa` 构建，连接同一份独立库。停止其他业务请求，运行两轮并分别保存标准输出。默认每轮每版小样本 40 次、百件 10 次，含反序并发，输出逐次耗时、SQL 数及锁等待。测量用的订单会保留，运行时间较长时关注超时关单对全局计数的干扰。
3. 最后一条只回归 10 轮、每轮 32 人争抢最后一件商品，不准备千单。执行后再运行逐单核验。以上性能采样和自然等待不在默认 CI 里。

### 第六轮商家订单与结算

使用本机独立 MySQL 8.4，开启 Performance Schema 语句摘要，给监测账号读取权限。测量时停止其他业务流量。以下命令会创建大量测试记录，不加入普通 CI。

```powershell
python tests/performance/orders.py --port 8081 --isolated-test-db --baseline
python tests/performance/orders.py --port 8081 --isolated-test-db --seller <上一步输出的店主登录名>
python tests/performance/checkout_cost.py --port 8081 --isolated-test-db --client-config C:\临时目录\client.cnf --samples 5
```

保持脚本版本不变。第一条指向旧版 `161bee5`，记录 32 人抢购和 1,000 单全量基线。切换到新版应用，复用同一隔离库后执行第二条，读满 50 页并逐单比较。只测新版可省略第一条和第二条的 `--seller` 参数。第三条在新旧版本分别运行，对已准备好的购物车发起新结算，输出每次 SQL 数量、语句摘要、行锁等待和 HTTP 时间。详情见[本轮实测](../docs/development/开发纪要.md)。
