package cn.edu.shoppinglab.cluster;

import jakarta.annotation.PreDestroy;
import java.io.IOException;
import java.time.Duration;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import org.apache.commons.pool2.impl.GenericObjectPoolConfig;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import redis.clients.jedis.ClientSetInfoConfig;
import redis.clients.jedis.CommandObject;
import redis.clients.jedis.CommandObjects;
import redis.clients.jedis.Connection;
import redis.clients.jedis.ConnectionPool;
import redis.clients.jedis.DefaultJedisClientConfig;
import redis.clients.jedis.HostAndPort;
import redis.clients.jedis.JedisClientConfig;
import redis.clients.jedis.JedisPubSub;
import redis.clients.jedis.RedisProtocol;
import redis.clients.jedis.exceptions.JedisConnectionException;
import redis.clients.jedis.params.GetExParams;
import redis.clients.jedis.params.SetParams;

/** 集群专用 Redis。会话只存用户号，撤销通知和键名均不携带原始 Cookie。 */
@Component
@ConditionalOnProperty(name = "shop.cluster.enabled", havingValue = "true")
final class RedisClusterStore implements ClusterStore {
    private static final String PREFIX = "gogo:cluster:v1:";
    private static final String CHANNEL = PREFIX + "events";
    private static final String REVOKE = "revoke:";
    private static final String RESET = "resync";
    private final HostAndPort endpoint;
    private final JedisClientConfig config;
    private final CommandObjects commands = new CommandObjects(RedisProtocol.RESP2);
    private volatile ConnectionPool pool;
    private final AtomicBoolean resync = new AtomicBoolean();
    private volatile boolean subscribed, closed;
    private volatile Connection subscription;
    private Thread listener;

    RedisClusterStore(Environment env) {
        String host = env.getProperty("shop.cluster.host", "127.0.0.1");
        int port = env.getProperty("shop.cluster.port", Integer.class, 6379);
        String secret = env.getProperty("shop.cluster.password");
        if (host.isBlank() || port < 1 || port > 65535 || secret == null || secret.isBlank())
            throw new IllegalArgumentException("集群 Redis 地址、端口或认证配置无效");
        endpoint = new HostAndPort(host, port);
        config = DefaultJedisClientConfig.builder().password(secret).serverDefaultProtocol()
                .clientSetInfoConfig(ClientSetInfoConfig.DISABLED).connectionTimeoutMillis(500)
                .socketTimeoutMillis(700).blockingSocketTimeoutMillis(6000).build();
        pool = newPool();
    }

    private ConnectionPool newPool() {
        var options = new GenericObjectPoolConfig<Connection>();
        options.setMaxTotal(32);
        options.setMaxIdle(16);
        options.setMaxWait(Duration.ofMillis(300));
        options.setJmxEnabled(false);
        return new ConnectionPool(endpoint, config, options);
    }

    private <T> T execute(CommandObject<T> command) {
        var current = pool;
        try (var connection = current.getResource()) {
            return connection.executeCommand(command);
        } catch (RuntimeException failure) {
            if (failure instanceof JedisConnectionException && current == pool) current.clear();
            throw new ClusterUnavailableException();
        }
    }

    @Override public boolean ready() { return subscribed && !closed; }

    @Override public void checkAvailable() {
        if (!ready() || !"PONG".equals(execute(commands.ping()))) throw new ClusterUnavailableException();
    }

    private String key(String id) { return PREFIX + "session:" + ClusterStore.fingerprint(id); }

    @Override public void create(String id, long userId, long ttlSeconds) {
        String status = execute(commands.set(key(id), Long.toString(userId), SetParams.setParams().nx().ex(ttlSeconds)));
        if (!"OK".equals(status)) throw new ClusterUnavailableException();
    }

    @Override public Long find(String id, long ttlSeconds) {
        // GETEX 仅续期仍存在的键，不会在注销之后重新写入请求快照。
        String value = execute(commands.getEx(key(id), GetExParams.getExParams().ex(ttlSeconds)));
        if (value == null) return null;
        try {
            long user = Long.parseLong(value);
            if (user > 0) return user;
        } catch (NumberFormatException malformed) {
            throw new ClusterUnavailableException();
        }
        throw new ClusterUnavailableException();
    }

    @Override public boolean isCurrent(String id, long userId) {
        // 目录组合流也要检查。心跳和消息都不能延长会话有效期。
        return ready() && Long.toString(userId).equals(execute(commands.get(key(id))));
    }

    @Override public void delete(String id) {
        execute(commands.del(key(id)));
        publish(REVOKE + ClusterStore.fingerprint(id));
    }

    @Override public void publish(String payload) {
        try {
            execute(commands.publish(CHANNEL, payload));
        } catch (ClusterUnavailableException error) {
            // 交易已提交，不把通知故障转成交易失败。恢复后通知所有节点重连回读。
            resync.set(true);
        }
    }

    @Override public synchronized void listen(Consumer<String> message, Consumer<String> revoked, Runnable disconnected) {
        if (listener != null || closed) throw new IllegalStateException("集群通知订阅不可重复启动");
        listener = Thread.ofVirtual().name("cluster-subscription").start(() -> {
            while (!closed) {
                try (var connection = new Connection(endpoint, config)) {
                    subscription = connection;
                    if (closed) return;
                    var policy = connection.executeCommand(commands.configGet("maxmemory-policy"));
                    if (!"noeviction".equals(policy.get("maxmemory-policy"))) throw new ClusterUnavailableException();
                    var subscriber = new JedisPubSub() {
                        @Override public void onSubscribe(String channel, int count) {
                            subscribed = CHANNEL.equals(channel);
                        }
                        @Override public void onMessage(String channel, String payload) {
                            if (!CHANNEL.equals(channel)) return;
                            if (RESET.equals(payload)) disconnected.run();
                            else if (payload.startsWith(REVOKE)) revoked.accept(payload.substring(REVOKE.length()));
                            else message.accept(payload);
                        }
                    };
                    Thread heartbeat = Thread.ofVirtual().name("cluster-ping").start(() -> ping(subscriber, connection));
                    try {
                        subscriber.proceed(connection, CHANNEL);
                    } finally {
                        heartbeat.interrupt();
                    }
                } catch (RuntimeException failure) {
                    // 认证错误、订阅丢失或网络中断均不能退回本地会话。
                } finally {
                    subscriptionLost(disconnected);
                }
                if (!pause(500)) break;
            }
        });
    }

    void subscriptionLost(Runnable disconnected) {
        boolean wasReady = subscribed;
        subscribed = false;
        subscription = null;
        if (wasReady) {
            retireConnections();
            disconnected.run();
        }
    }

    // 仅清空闲连接会漏掉仍在使用的旧连接。换池后旧连接归还时只会进入已关闭的旧池。
    private synchronized void retireConnections() {
        if (closed) return;
        var previous = pool;
        pool = newPool();
        previous.close();
    }

    private void ping(JedisPubSub subscriber, Connection connection) {
        while (pause(2000) && subscription == connection) {
            if (!ready()) continue;
            try {
                subscriber.ping();
                if (resync.getAndSet(false)) publish(RESET);
            } catch (RuntimeException failure) {
                disconnect(connection);
                return;
            }
        }
    }

    private boolean pause(int millis) {
        if (closed) return false;
        try {
            Thread.sleep(millis);
            return !closed;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private void disconnect(Connection connection) {
        try {
            connection.forceDisconnect();
        } catch (IOException ignored) {
            // 已断开，订阅循环自行清理。
        }
    }

    @PreDestroy
    synchronized void close() {
        closed = true;
        if (listener != null) listener.interrupt();
        var connection = subscription;
        if (connection != null) disconnect(connection);
        pool.close();
    }
}
