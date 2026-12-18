package cn.edu.shoppinglab.product;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.Socket;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

import org.apache.commons.pool2.impl.GenericObjectPoolConfig;
import org.junit.jupiter.api.Test;
import redis.clients.jedis.ConnectionPool;
import redis.clients.jedis.DefaultJedisSocketFactory;
import redis.clients.jedis.JedisClientConfig;
import redis.clients.jedis.exceptions.JedisConnectionException;
import redis.clients.jedis.exceptions.JedisDataException;
import redis.clients.jedis.exceptions.JedisException;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class JedisCatalogStoreTest {
    private final ByteArrayOutputStream sent = new ByteArrayOutputStream();

    @Test
    void borrowsLazilyReusesTheConnectionAndWritesWithAtomicExpiry() throws IOException {
        var socket = socket("$-1\r\n+OK\r\n$3\r\n笔\r\n");
        try (var factories = mockConstruction(DefaultJedisSocketFactory.class,
                (factory, context) -> when(factory.createSocket()).thenReturn(socket));
             var store = new JedisCatalogStore("127.0.0.1", 6379, "")) {
            factories.constructed().forEach(factory -> verify(factory, never()).createSocket());
            assertNull(store.get("k"));
            store.set("k", "笔", 17);
            assertEquals("笔", store.get("k"));
            String get = "*2\r\n$3\r\nGET\r\n$1\r\nk\r\n";
            assertEquals(get + "*5\r\n$3\r\nSET\r\n$1\r\nk\r\n$3\r\n笔\r\n$2\r\nEX\r\n$2\r\n17\r\n" + get,
                    sent.toString(UTF_8));
            verify(factories.constructed().getFirst()).createSocket();
            verify(socket, never()).close();
        }
        verify(socket, atLeastOnce()).close();
    }

    @Test
    void authenticatesBeforeUseAndPropagatesRedisWriteErrors() throws IOException {
        String token = UUID.randomUUID().toString();
        var socket = socket("+OK\r\n-ERR write failed\r\n");
        try (var factories = mockConstruction(DefaultJedisSocketFactory.class,
                (factory, context) -> when(factory.createSocket()).thenReturn(socket));
             var store = new JedisCatalogStore("127.0.0.1", 6379, token)) {
            assertThrows(JedisDataException.class, () -> store.set("k", "v", 5));
            assertTrue(sent.toString(UTF_8).startsWith("*2\r\n$4\r\nAUTH\r\n$36\r\n" + token + "\r\n"));
        }
    }

    @Test
    void connectionFailureIsNotRetriedOrReportedAsAMiss() {
        try (var factories = mockConstruction(DefaultJedisSocketFactory.class, (factory, context) ->
                when(factory.createSocket()).thenThrow(new JedisConnectionException("offline")));
             var store = new JedisCatalogStore("127.0.0.1", 6379, null)) {
            assertThrows(JedisException.class, () -> store.get("k"));
            verify(factories.constructed().getFirst()).createSocket();
        }
    }

    @Test
    void dropsOtherIdleConnectionsOnDisconnectBeforeTheNextProbe() throws IOException {
        var broken = socket("");
        var stale = socket("$-1\r\n$3\r\nold\r\n");
        var fresh = socket("$3\r\nnew\r\n");
        try (var factories = mockConstruction(DefaultJedisSocketFactory.class, (factory, context) ->
                when(factory.createSocket()).thenReturn(broken, stale, fresh));
             var store = new JedisCatalogStore("127.0.0.1", 6379, "")) {
            // 在首条连接读到 EOF 前，让另一次请求借出并归还第二条连接。
            when(broken.getInputStream()).thenAnswer(call -> {
                assertNull(store.get("other"));
                return new ByteArrayInputStream(new byte[0]);
            });
            assertThrows(JedisConnectionException.class, () -> store.get("k"));
            verify(stale, atLeastOnce()).close();
            assertEquals("new", store.get("k"));
        }
    }

    @Test
    void boundsPoolSizeAndWaitsForConnectionsAndReplies() {
        var options = new AtomicReference<JedisClientConfig>();
        var pool = new AtomicReference<GenericObjectPoolConfig<?>>();
        try (var pools = mockConstruction(ConnectionPool.class, (ignored, context) -> {
            for (var argument : context.arguments()) {
                if (argument instanceof JedisClientConfig config) options.set(config);
                if (argument instanceof GenericObjectPoolConfig<?> config) pool.set(config);
            }
        }); var store = new JedisCatalogStore("127.0.0.1", 6379, "")) {
            assertNotNull(options.get());
            assertNotNull(pool.get());
            assertTrue(options.get().getConnectionTimeoutMillis() > 0 && options.get().getConnectionTimeoutMillis() < 300);
            assertTrue(options.get().getSocketTimeoutMillis() > 0 && options.get().getSocketTimeoutMillis() < 300);
            assertTrue(pool.get().getMaxTotal() > 0 && pool.get().getMaxTotal() <= 64);
            long wait = pool.get().getMaxWaitDuration().toMillis();
            assertTrue(wait >= 0 && wait < 100);
        }
    }

    // 仅替换网络，保留真实连接池、鉴权、RESP 编码和错误解析。
    private Socket socket(String replies) throws IOException {
        var socket = mock(Socket.class);
        when(socket.isBound()).thenReturn(true);
        when(socket.isConnected()).thenReturn(true);
        when(socket.getInputStream()).thenReturn(new ByteArrayInputStream(replies.getBytes(UTF_8)));
        when(socket.getOutputStream()).thenReturn(sent);
        return socket;
    }
}
