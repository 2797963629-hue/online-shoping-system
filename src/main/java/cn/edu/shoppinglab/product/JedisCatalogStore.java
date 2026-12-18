package cn.edu.shoppinglab.product;

import java.time.Duration;

import org.apache.commons.pool2.impl.GenericObjectPoolConfig;
import redis.clients.jedis.ClientSetInfoConfig;
import redis.clients.jedis.CommandObject;
import redis.clients.jedis.CommandObjects;
import redis.clients.jedis.Connection;
import redis.clients.jedis.ConnectionPool;
import redis.clients.jedis.DefaultJedisClientConfig;
import redis.clients.jedis.HostAndPort;
import redis.clients.jedis.RedisProtocol;
import redis.clients.jedis.exceptions.JedisConnectionException;
import redis.clients.jedis.params.SetParams;

/** 单节点目录缓存。连接按需建立，失败交给上层统一降级。 */
final class JedisCatalogStore implements CatalogStore {
    private final CommandObjects commands = new CommandObjects(RedisProtocol.RESP2);
    private final ConnectionPool connections;

    JedisCatalogStore(String host, int port, String password) {
        var pool = new GenericObjectPoolConfig<Connection>();
        pool.setMaxTotal(16);
        pool.setMaxIdle(pool.getMaxTotal());
        pool.setMaxWait(Duration.ofMillis(25));
        pool.setJmxEnabled(false);

        var config = DefaultJedisClientConfig.builder()
                .connectionTimeoutMillis(80)
                .socketTimeoutMillis(80)
                .serverDefaultProtocol()
                .clientSetInfoConfig(ClientSetInfoConfig.DISABLED);
        if (password != null && !password.isEmpty()) config.password(password);
        // 直接使用 Jedis 池，避免 RedisClient 在构造时借连接探测协议。
        connections = new ConnectionPool(new HostAndPort(host, port), config.build(), pool);
    }

    @Override
    public String get(String key) {
        return execute(commands.get(key));
    }

    @Override
    public void set(String key, String value, int ttlSeconds) {
        execute(commands.set(key, value, SetParams.setParams().ex(ttlSeconds)));
    }

    private String execute(CommandObject<String> command) {
        try (var connection = connections.getResource()) {
            return connection.executeCommand(command);
        } catch (JedisConnectionException failure) {
            // Redis 重启时，避免池内旧连接在后续探测中逐一触发冷却。
            connections.clear();
            throw failure;
        }
    }

    @Override
    public void close() {
        connections.close();
    }
}
