# 购go 双节点隔离演练

这套配置用于一次性测试。Nginx 在两个应用之间轮询，MySQL 是共享交易库，独立 Redis 保存会话并转发通知。所有端口只发布到本机。应用和数据库在同一私有网络，测试连接未配 TLS。禁止拿日常库或正式用户数据演练。

## 从空环境启动

在仓库根目录的 Bash 中运行，使用带 Compose V2 的 Docker、Python 3 和空闲的 18088、18089、18090 端口。首次构建可用项目 CI 的 Maven 镜像参数。集群覆盖文件不能叠加目录 Redis 覆盖文件。

```sh
export COMPOSE_PROJECT_NAME="gougo-cluster-$(openssl rand -hex 6)"
export COMPOSE_FILE=compose.yaml:compose.cluster.yaml
export GOUGO_DEMO_PASSWORD="$(openssl rand -hex 24)"
export GOUGO_ROOT_PASSWORD="$(openssl rand -hex 24)"
export GOUGO_SESSION_PASSWORD="$(openssl rand -hex 24)"
export GOUGO_PROFILE=capacity
export GOUGO_PORT=18088 GOUGO_PEER_PORT=18089 GOUGO_GATEWAY_PORT=18090
docker compose build --build-arg CI_MAVEN_MIRROR=true app
docker compose pull sessions gateway
docker compose up --no-build --pull never -d --wait --wait-timeout 240
python -B tests/performance/cluster_probe.py --port 18088 --peer 18089 --gateway 18090 --isolated-test-db
python -B tests/performance/cluster_jobs.py --port 18088 --peer 18089 --isolated-test-db --compose
python -B tests/verify_database.py --compose
```

第一个脚本需要两端初始没有其他事件连接。它校验账户、私有推送与旁观者隔离、目录回读及旧凭证失效。第二个脚本持有本批订单行锁，等两个独立事务同时排队，再检查释放和退款只发生一次。保持恰好两个应用连接该库。脚本会保留新建的合成交易。

## 服务切换

在第一个终端运行以下命令，保持进程以便同一个客户端保留内存中的登录凭证。

```sh
python -B -u tests/performance/cluster_failover.py --port 18088 --peer 18089 --gateway 18090 --isolated-test-db
```

另开终端，并指向同一个项目和同一组环境变量。脚本每次仅打印一个信号，在对应操作完成后，向脚本输入同名信号再回车。CI 中的 [cluster 步骤](../.github/workflows/ci.yml) 自动完成这些操作，不需要手动切换。

| 信号 | 隔离环境中的操作 | 预期 |
| --- | --- | --- |
| app-down | `docker compose stop app` | 网关使用原会话访问另一节点 |
| app-up | `docker compose up --no-build --no-deps -d --wait app` | 重启节点认出原用户 |
| peer-down | `docker compose stop peer` | 换另一方向验证 |
| peer-up | `docker compose up --no-build --no-deps -d --wait peer` | 双节点可用 |
| sessions-down | `docker compose stop sessions` | 三个入口的私有接口返回 503，商品分类可读 |
| sessions-up | `docker compose up --no-build --no-deps -d --wait sessions` | 内存库重启，旧凭证 401，重新登录后两端通用 |

测试完成后先用 `docker compose ps -a` 核对项目，确认不再需要本次一次性数据时用 `docker compose down -v` 清理这个专属项目。切回单机时使用原本的单机配置和独立项目名，用户需要重新登录。

## 使用边界

- 仅在 `shop.cluster.enabled=true` 时启用。两个应用使用一致的 Cookie 名、超时和身份库。Redis 7.4 采用 noeviction，禁用持久化，独立于商品缓存。临时不可达时暂停私有操作。恢复后重新验证仍存活的凭证。
- 双节点关闭进程内和二级商品缓存，直接从共享库重读。若今后启用共享目录缓存，须另测失效丢失、冷启动和写事务并发。单节点的缓存压测数字不能代替双节点容量。
- Pub/Sub 只负责刷新提示，不能重放丢失消息。重连后由客户端重新读取授权数据。网关关闭缓冲，读取连接失败可换节点，写入不自动重试。客户端面对不确定交易结果要沿用原请求号核实。
- 来源限流按直连地址独立计数，反向代理会汇聚来源。本演练保持默认关闭，不构成跨节点统一防护。Nginx、Redis、MySQL 各只有一个进程。实例切换并未覆盖整机故障。
