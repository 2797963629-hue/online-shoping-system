# GG-021 双机压测预检

使用两台资源独立的测试机。服务机运行应用、独立 MySQL 和可选 Redis，Linux 负载机运行 Node、Python、MySQL 客户端和 OpenSSH。两台机器使用同一提交。先在可信管理界面核对两台主机的资源归属、地址和 SSH 主机密钥。回环转发本身无法证明机器相互独立。单机演练必须单列。

## 1. 服务机

按[容量验收说明](../README.md#72-万人容量验收)准备一次性环境，使用 Java 21、MySQL 8.4 和完整样例库。只绑定 `127.0.0.1`，应用使用 18211，MySQL 使用 13411，保持 Performance Schema 开启。每次正式压测重建测试实例。独立服务机上用受信任的管理连接记录 `SELECT @@server_uuid, @@port;`，不要从待验证的隧道取得期望值。禁止复用日常数据库、账号和端口。

应用使用独立业务账号，按本轮待测参数启动容量模式，准备真实账号时关闭来源限额。所有隧道请求在应用看来来自同一来源。记录实际堆、CPU、缓存、限流开关和广播参数。服务机上检查监听地址，Linux 可执行 `ss -H -ltn '( sport = :18211 or sport = :13411 )'`，两个端口均应只绑定 IPv4 回环。

另建仅从回环访问的临时账号 `gougo_load` 用于造数和核验，随机口令用 32 至 128 位英数字、下划线或连字符。仅授予下列权限，账号的主机部分以实际回环匹配为准。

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

## 3. 负载与收尾

以下步骤会写入测试数据。每次临近启动再预检。先用 200 人试跑。后续在新的独立实例中更新 UUID 并复核端口，将人数和每秒请求分别改为 10000 和 1000，分场运行 180 秒、900 秒。不要复用预检失败的配置。

```bash
"${check[@]}" && python3 -B tests/performance/capacity.py "${base[@]}" \
  --customers --streams --storefront --stagger candidate --users 200 --rps 20 --seconds 60
```

- `memory_guard=load_host_only` 表示驱动的 320 MiB 保护只覆盖负载机。服务机独立采集可用内存、交换、进程 CPU 和常驻内存，可另开终端运行 `python3 -B tests/performance/operations_probe.py --mode watch --port 18211 --isolated-test-db --seconds 1800` 观察 JVM 和连接池。探针只采样。服务机也要设置独立资源保护，触线、监控中断或 SSH 重连时中止并保存失败样本。
- 记录双端 CPU、网络和 SSH 进程开销。单条加密连接承载所有通道，可能引入排队或丢包后的相互等待。单列每分钟门槛、通知覆盖、峰值和交易对账，结果只适用于该拓扑。
- 在隧道保持期间用 `python3 -B tests/verify_database.py --client-config "$HOME/gougo-load.cnf"` 复核。中断时也要核验。完成后关闭隧道、停止临时服务、撤销测试账号并处置一次性库和配置。只归档脱敏指标。
