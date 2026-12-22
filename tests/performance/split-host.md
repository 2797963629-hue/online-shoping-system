# GG-021、GG-042 双机压测预检

使用两台资源独立的测试机。服务机运行应用、独立 MySQL 和可选 Redis，Linux 负载机运行 Node、Python、MySQL 客户端和 OpenSSH。两台机器使用同一提交。先在可信管理界面核对两台主机的资源归属、地址和 SSH 主机密钥。回环转发本身无法证明机器相互独立。单机演练必须单列。

首次[双机实测](../../docs/development/开发纪要.md#双机实测)使用单路 SSH 转发应用与数据库，两端独立采样。千人档中转发进程占用了较多压测机 CPU，复测应记录 SSH、Node 和服务端用量，并为两台主机分别设置停止保护。

默认沿用双回环转发。第 14 轮可单独对照应用直连模式，HTTP 和 SSE 走两机私网，MySQL 始终经 SSH 回环转发。两组使用相同版本、硬件、初始化数据、负载和采样设置，每次只改变一项。直连使用明文 HTTP，限两台受控机器的隔离测试网络和一次性账号。

## 1. 服务机

按[容量验收说明](../README.md#72-万人容量验收)准备一次性环境，使用 Java 21、MySQL 8.4 和完整样例库。默认只绑定 `127.0.0.1`，应用使用 18211，MySQL 使用 13411，保持 Performance Schema 开启。每次正式压测重建测试实例。独立服务机上用受信任的管理连接记录 `SELECT @@server_uuid, @@port;`，不要从待验证的隧道取得期望值。禁止复用日常数据库、账号和端口。

应用使用独立业务账号，按本轮待测参数启动容量模式，准备真实账号时关闭来源限额。两种模式下负载均来自单一来源。记录实际堆、CPU、缓存、限流开关和广播参数。服务机上检查监听地址，Linux 可执行 `ss -H -ltn '( sport = :18211 or sport = :13411 )'`，默认两个端口均应只绑定 IPv4 回环。

直连时先限制安全组及主机防火墙，应用端口只允许负载机私网地址的 `/32` 和服务机本地探针。额外将应用端口发布到服务机指定的私网 IPv4，保留回环监听供本地采样。禁止放行整个网段、发布到通配地址或开放公网入口。核验实际路由、容器端口映射和入站限制，确认无法从其他来源访问后才开始。MySQL 端口仍只在服务机回环发布。

使用 Docker 时，预检会比对 MySQL 的 `@@port`。临时 Compose 覆盖文件应让数据库进程也监听 13411，回环映射为 `127.0.0.1:13411:13411`，同步调整健康检查和容器内 JDBC 端口。仅将宿主机 13411 映射到容器 3306 会导致身份预检失败。

另建仅可通过指定路径访问的临时账号 `gougo_load` 用于造数和核验，随机口令用 32 至 128 位英数字、下划线或连字符。仅授予下列权限。下例适用回环来源。Docker 网桥可能让 MySQL 看到独立测试网络的网关地址，应核对 `USER()`、`CURRENT_USER()` 与网关，只授权实际来源，勿使用通配主机。

```sql
GRANT SELECT ON shopping_lab.* TO 'gougo_load'@'127.0.0.1';
GRANT SELECT ON performance_schema.events_statements_summary_by_digest TO 'gougo_load'@'127.0.0.1';
GRANT INSERT, DELETE ON shopping_lab.user_account TO 'gougo_load'@'127.0.0.1';
GRANT INSERT, DELETE ON shopping_lab.user_role TO 'gougo_load'@'127.0.0.1';
GRANT INSERT, DELETE ON shopping_lab.shop TO 'gougo_load'@'127.0.0.1';
GRANT INSERT, DELETE ON shopping_lab.product TO 'gougo_load'@'127.0.0.1';
GRANT INSERT, DELETE ON shopping_lab.stock_log TO 'gougo_load'@'127.0.0.1';
```

在两台机器分别核对文件描述符、临时端口、物理内存和容器限额，尤其检查两端 SSH 进程及 JVM 的实际限制。万人连接加普通请求需要过万的单进程文件描述符和可用端口。资源不足时先缩小样本。

## 2. Linux 负载机

准备 Python 3.10+、Node.js 24、MySQL 8.4 客户端和 iproute2 的 `ss`。在仓库外以 0600 权限保存 `$HOME/gougo-load.cnf`。严格按下列顺序保存，替换最后一行的占位符，不在命令行传口令。

```ini
[client]
host=127.0.0.1
user=gougo_load
port=13411
password=<独立测试口令>
```

用独立 Bash 终端，将 `GOUGO_SSH_TARGET` 设为已核验的测试用户名和主机地址。服务端应只允许到相应回环端口的本地转发。下列命令输出的 PID 供第二个终端使用。保持前台运行，如报错立即停止。

```bash
echo "$$"
exec ssh -F /dev/null -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=2 \
  -L 127.0.0.1:18211:127.0.0.1:18211 -L 127.0.0.1:13411:127.0.0.1:13411 \
  "${GOUGO_SSH_TARGET:?}"
```

同一用户在第二个 Bash 终端进入仓库根目录，设置 `SSH_PID` 为上一步 PID，`DB_UUID` 为服务机独立取得的 UUID。先只运行预检。

```bash
base=(--port 18211 --client-config "$HOME/gougo-load.cnf" --isolated-test-db)
check=(python3 -B tests/performance/split_preflight.py "${base[@]}" \
  --ssh-pid "${SSH_PID:?}" --server-uuid "${DB_UUID:?}")
"${check[@]}"
```

预检只读。按失败阶段排查配置和权限 `config`、两个回环监听及同一 SSH 进程 `listeners`、MySQL 版本、端口、UUID 和账号可见库 `instance`、结构与流水 `schema`、Performance Schema 与 HTTP 目录首页 `catalog`。预检不跟随重定向。两份相同样例可能出现在不同库，仍需人工核对服务配置。驱动会先向数据库插入测试商品，再用本批随机标识核对 HTTP 和数据库，匹配后才开始 HTTP 写入。

### 可选的私网直连

选择此模式时，用下列两组命令替换上面的 SSH 和预检步骤。第一个终端的 `GOUGO_SSH_TARGET` 使用已核验的用户名和服务机私网 IPv4。只转发数据库，SSH 不经跳板、不复用其他进程。

```bash
echo "$$"
exec ssh -4 -F /dev/null -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=2 \
  -L 127.0.0.1:13411:127.0.0.1:13411 "${GOUGO_SSH_TARGET:?}"
```

第二个终端设置 `APP_HOST` 为同一服务机的私网 IPv4，`SSH_PID` 和 `DB_UUID` 的取得方式不变。只接受 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16` 内的标准点分十进制地址。主机名、URL、附带端口和 IPv6 均会被拒绝。

```bash
base=(--port 18211 --client-config "$HOME/gougo-load.cnf" --isolated-test-db \
  --app-host "${APP_HOST:?}" --ssh-pid "${SSH_PID:?}" --server-uuid "${DB_UUID:?}")
check=(python3 -B tests/performance/split_preflight.py "${base[@]}")
"${check[@]}"
```

在 `listeners` 阶段核验数据库回环监听和同一 SSH 进程唯一的已建立 TCP 连接。`ss -H -tnp` 应显示另一私网 IPv4 发起、对端等于 `APP_HOST` 的连接。此检查不能代替服务机来源控制。直连仅支持 `capacity.py --customers`，运行时会在造数前重新执行完整预检。造数、对账、清理等各批 SQL 在各自连接内复核 UUID 和端口，身份变化会中止操作。使用同一终端的 `base` 和 `check` 继续下节。

## 3. 负载与收尾

以下步骤会写入测试数据。先用 200 人试跑 60 秒。每场重建独立测试数据库，更新 UUID、核对端口并重新预检。按资源余量依次测试 1000、3000、5000、8000、10000 人，每档 180 秒，基础 RPS 为人数的十分之一。未通过就停在当前档排查，必要时降低人数确认可通过的范围。万人短测通过后再单独运行 900 秒。不要复用预检失败的配置。

```bash
"${check[@]}" && python3 -B tests/performance/capacity.py "${base[@]}" \
  --customers --streams --storefront --stagger candidate --users 200 --rps 20 --seconds 60
```

- `memory_guard=load_host_only` 表示驱动的 320 MiB 保护只覆盖负载机。服务机独立采集可用内存、交换、进程 CPU 和常驻内存，可另开终端运行 `python3 -B tests/performance/operations_probe.py --mode watch --port 18211 --isolated-test-db --seconds 1800` 观察 JVM 和连接池。探针只采样。服务机也要设置独立资源保护，触线、监控中断或 SSH 重连时中止并保存失败样本。
- 分别记录拓扑、双端 CPU、网络和 SSH 进程开销。默认模式的单条加密连接承载所有通道，可能引入排队或丢包后的相互等待。单列每分钟门槛、通知覆盖、峰值和交易对账，结果只适用于该拓扑。
- 在隧道保持期间用 `python3 -B tests/verify_database.py --client-config "$HOME/gougo-load.cnf"` 复核。中断时也要核验。完成后关闭隧道、停止临时服务，撤销私网端口发布、临时放行规则和测试账号，处置一次性库和配置。只归档脱敏指标。

## 4. 第 19 轮的双端联停与证据

控制机在本地运行 `split_control.py`。该工具不创建实例、不安装依赖、不修改 SSH 授权，也不自动销毁数据库。每次只执行一场。沿用前述私网直连、独立建库、SSH 对端核验和来源限制。

- 控制机的两条管理连接分别绑定已核验的主机密钥。两端同一路径部署同一提交。`BASELINE` 是提交全号，`SHA256SUMS` 列出包内代码、资源及应用校验值。凭据留在包外。两端 `bin` 可放测试专用客户端。服务端 `service.cnf` 是独立库的本地管理配置，负载端 `load.cnf` 是上述最小权限配置，均仅当前用户可读写。
- 独立取得数据库 UUID 和压测端隧道 PID。服务端每次采样校验 UUID，压测端做私网、身份和商品对照。控制端检查两端预装的校验清单，预检成功后才启动受保护的驱动。业务 HTTP 与 SSE 不经控制机。
- 服务监控首次采样成功后才放行。每端独立守护，监控故障、心跳过期、隧道退出、控制通道断开或低内存时停止。负载端驱动需持续收到父进程许可，父进程失联时清理独立进程组。运行期间保持控制机在线。故障后两端各自尝试全库复核，无法验证时保留失败状态。未经授权不要重建失联连接继续原场。
- 预读、两进程、384 个 HTTP 连接、4096 个在途请求，负载脚本按原逐分钟标准判定。控制器收集严格证据和两端摘要，保留进程退出结果。原始日志留在两端受保护目录，禁止上传。

每场以全新目录与全新结果文件执行。控制机从本仓库运行以下示例，路径和 SSH 别名取自隔离环境。

```bash
python -B tests/performance/split_control.py --isolated-test-db \
  --service service19 --load load19 --ssh-config "$SSH_CONFIG" \
  --work-dir "$STAGE" --commit "$COMMIT" --app-host "$APP_HOST" \
  --server-uuid "$DB_UUID" --ssh-pid "$SSH_PID" \
  --run run-01 --users 200 --seconds 60 --output run-01.json
```

仅在本档通过后升档。第 19 轮另加 400、600 人旧瓶颈对照和 1,800 秒万人档。将同一提交下万人 180、900、1800 秒三场的控制器输出按原样放入 `runs` 数组，顶层 `topology` 为 `ecs-private-split`，`commit` 为相同 Git 提交全号。使用 `python -B tests/performance/verify_split_release.py 证据文件.json` 复核。该命令验证指标一致性，主机归属与拓扑需要在实际部署中另行核对。

### 真实注册耗时与计时边界

双机控制器在私网模式使用 `GOUGO_SPLIT_SETUP=1`。两个分片各允许 3 个并行注册，最长 3,600 秒。顾客注册完成后若等待超过 10 分钟，分片低频核对本人资料。补货商家在每次注册进度上报时核对身份。两个分片结束上述请求后才开始原有预读，准备期校验次数分别列入 `setup.keepAliveProfiles` 与 `setup.sellerKeepAliveProfiles`。两端守护时长上限为测量窗口加 4,200 秒，贯穿准备和测量。正式窗口、连接数量、补货首轮回查、逐分钟延迟和逐笔核验沿用原标准。

## 5. 双机直接万人续测

这轮按项目所有者指定的规模运行，跳过历史阶梯。每场先核对部署校验和、服务器身份、回环端口、私网来源、独立数据库、预算和两端保护。沿用上面的控制命令，把人数改为 `--users 10000`。每次指定唯一的 `--run` 与 `--output`，每场重新建库并取得新的 UUID。

| 参数 | 场景和验收 |
| --- | --- |
| `--scenario precise` | A 精准过滤，独立执行 180、900、1800 秒。1000 个目录样本外，补货与交易品均在关键词第 34 页。用户 0 固定在该页，另有 238 人命中。首次万人收到明确补货通知，相关 239 人在第 10 秒前读到补货值。每分钟核对后续覆盖，结束时每人最后一次交易品读数及独立公开页库存都必须正确。 |
| `--scenario full` | B 全员回查，独立执行 180、900、1800 秒。沿用首轮全员、每分钟全员后续回查及旧版所有交易、延迟、资源和对账门槛。 |
| `--scenario hot --seconds 180` | C 一次万人单品抢购，180 仅是调度器预算参数。要求万名顾客全部预连接并发起，1000 笔预占和付款，9000 次售罄，无其他失败，核对库存、流水与两次交易快照。独立给出发压跨度与成交时延。 |

A、B 在两分片合计 384 条 HTTP 连接和 4096 个在途请求以内，分别给基础请求 128/1024、目录回查 256/3072。每人每分钟六次基础操作。分别核验每分钟 60000 次基础请求、500 笔模拟付款、2000 次加购与 3000 条私有通知。基础请求和回查各自 P95 不超过 300 ms、P99 不超过 1000 ms。掉线、漏发、未完成、误发和对账异常均保留原判定。纯库存通知在 A 只读列表，无法精确判断则保守回读列表与分类。A 的跳过率为 skipped / received，按收到的通知条数计算。updateMs 含合并等待，起点是客户端收到待处理通知，终点是回查完成。restockToStock 从发起补货计时到读到正确库存。两者均不含浏览器绘制时间。

压测端保留每个分片的 worker-N.jsonl。峰值是该秒相应请求发起时观测到的分片状态，不能将两份峰值相加当成瞬时全局峰值。服务端在 fault.samples.jsonl 留下时间、CPU 累计值、内存、连接池和 SQL 计数，另有两端独立的每秒保护。原始日志只在受保护目录复核。

将同一提交的七份通过记录按原样放入 `runs`，顶层 `commit`、`topology` 与上节一致。执行 `python -B tests/performance/verify_scenarios.py 证据文件.json` 离线重算。任一缺档、错用场景、跨版本或失败均无法通过。另可将三份 B 单独交给旧版双机复核脚本。保留失败和中断场次并单列，不以重试覆盖历史。

### 5.1 第 19 轮复测配置

[九场索引](../../docs/development/capacity-19b-index.json)的 `proxy` 记录每场实际转发路径。测试前在独立环境确认服务机私网地址、施压机来源 /32 和本场容器身份。代理只监听服务机私网地址的 18211，入口拒绝其他来源。数据库端口和管理探针保留回环限制。切换配置前先结束上一场并检查旧代理和测试栈已退出。

- 服务机使用 Java 21、MySQL 8.4、Redis 7.4。Tomcat 最大线程 40，Hikari 上限 20。G1 使用 `-Xms1024m -Xmx2048m -XX:MaxGCPauseMillis=40 -XX:CICompilerCount=2`，开启 GC 日志。目录事件合并时间 50 ms，Redis 目录 TTL 45 秒。施压机使用 Node 24.24.0。
- `loopback-tcp` 用 HAProxy 2.4.30 TCP 模式转至 `127.0.0.1:18211`，由本机端口映射到容器。2 线程、最多 16000 连接，建连超时 5 秒，客户与服务端空闲超时 2 小时。A 三场、B 的 3 分钟与首次 15 分钟、C 中断场均走此路径。
- `bridge-tcp` 只将上游换成本场应用容器的桥接地址和 8080 端口。每次重建后从当前 Compose 项目读取并核对网络和容器，再生成上游地址。管理探针仍通过回环访问。B 的 15 分钟复测及 30 分钟使用这条路径。
- `hot-http-16` 单独供 C 使用。HTTP 模式转至 `127.0.0.1:18211`，上游服务器设置 `maxconn 16`，`http-reuse always`、`retries 0`。建连、排队、请求头、保持连接、客户端和服务端超时依次为 5、29、45、60、60、60 秒。抢购客户端 30 秒时限不变，所有排队计入成绩。避免将此上游限制用于 SSE 长连接场景。

### 5.2 独立页面观察

完成正式场并另建隔离库，用唯一字母数字关键词建立库存 1 的可见商品。施压机的临时低权限用户运行 `python3 -B tests/performance/storefront_latency.py --app-host "$APP_HOST" --keyword "$KEYWORD" --product-id "$PRODUCT_ID"`。只在该机使用临时浏览器配置，保留浏览器沙箱，限制浏览器只能访问回环。打开观察器首条输出中的临时地址。浏览器通过观察器读取私网商品页和目录 SSE。

收到 `ready` 及前两次 `observed` 时，独立控制器各等 800 ms 后使用不同幂等号通过商家接口补货 1 件。使用同机 `time.time_ns() / 1e6` 记录请求发起和返回时刻。观察器的 `dom_ms` 和 `raf2_ms` 分别减去对应发起时刻，得到[样本](../../docs/development/capacity-19b-browser.json)中的 `dom` 和 `twoFrames`。核对库存依次为 2、3、4，最终 `passed` 为真并再次对账。不得将其合入正式负载分位数。
