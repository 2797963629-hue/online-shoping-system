package cn.edu.shoppinglab.cluster;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.springframework.beans.BeansException;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.context.annotation.ClassPathBeanDefinitionScanner;
import org.springframework.core.type.filter.RegexPatternTypeFilter;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.test.util.ReflectionTestUtils;
import redis.clients.jedis.CommandObject;
import redis.clients.jedis.Connection;
import redis.clients.jedis.ConnectionPool;
import redis.clients.jedis.exceptions.JedisConnectionException;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class RedisClusterStoreTest {
    private int stores(MockEnvironment env) {
        try (var context = new AnnotationConfigApplicationContext()) {
            context.setEnvironment(env);
            var scanner = new ClassPathBeanDefinitionScanner(context, false);
            scanner.addIncludeFilter(new RegexPatternTypeFilter(Pattern.compile(".*\\.RedisClusterStore")));
            scanner.scan("cn.edu.shoppinglab.cluster");
            context.refresh();
            return context.getBeansOfType(ClusterStore.class).size();
        }
    }

    @Test
    void enabledStoreRequiresAuthenticationAndValidPort() {
        var env = new MockEnvironment();
        assertEquals(0, stores(env));
        env.setProperty("shop.cluster.enabled", "true");
        assertThrows(BeansException.class, () -> stores(env));
        env.setProperty("shop.cluster.password", " ");
        assertThrows(BeansException.class, () -> stores(env));
        env.setProperty("shop.cluster.password", "offline-test");
        assertEquals(1, stores(env));
        env.setProperty("shop.cluster.port", "65536");
        assertThrows(BeansException.class, () -> stores(env));
    }

    @Test
    void subscriberLossRetiresThePoolEvenWhenTheFirstRequestWouldSkipPing() {
        try (var pools = mockConstruction(ConnectionPool.class)) {
            var store = new RedisClusterStore(new MockEnvironment().withProperty("shop.cluster.password", "test"));
            var previous = pools.constructed().getFirst();
            ReflectionTestUtils.setField(store, "subscribed", true);
            store.subscriptionLost(() -> assertFalse(store.ready()));
            assertThrows(ClusterUnavailableException.class, store::checkAvailable);
            verify(previous).close();
            assertEquals(2, pools.constructed().size());
            var fresh = pools.constructed().getLast();
            var connection = mock(Connection.class);
            when(fresh.getResource()).thenReturn(connection);
            when(connection.executeCommand(any(CommandObject.class))).thenReturn("PONG", (Object) null);
            ReflectionTestUtils.setField(store, "subscribed", true);
            store.checkAvailable();
            assertNull(store.find("expired", 60));
            verify(previous, never()).getResource();
            store.close();
        }
    }

    @Test
    void sessionCommandsUseNxAtomicRefreshAndReadOnlyStreamChecks() {
        var sent = new ArrayList<List<String>>();
        var connection = mock(Connection.class);
        when(connection.executeCommand(any(CommandObject.class))).thenAnswer(call -> {
            CommandObject<?> command = call.getArgument(0);
            var parts = new ArrayList<String>();
            command.getArguments().forEach(arg -> parts.add(new String(arg.getRaw(), StandardCharsets.UTF_8)));
            sent.add(parts);
            return switch (parts.getFirst()) {
                case "SET" -> "OK";
                case "GETEX", "GET" -> "7";
                case "DEL", "PUBLISH" -> 1L;
                default -> throw new AssertionError(parts.getFirst());
            };
        });
        try (var pools = mockConstruction(ConnectionPool.class,
                (pool, context) -> when(pool.getResource()).thenReturn(connection))) {
            var store = new RedisClusterStore(new MockEnvironment().withProperty("shop.cluster.password", "test"));
            assertFalse(store.ready());
            assertThrows(ClusterUnavailableException.class, store::checkAvailable);
            ReflectionTestUtils.setField(store, "subscribed", true);
            String id = "test-session";
            store.create(id, 7, 60);
            assertEquals(7L, store.find(id, 60));
            assertTrue(store.isCurrent(id, 7));
            assertFalse(store.isCurrent(id, 8));
            store.delete(id);
            String hash = ClusterStore.fingerprint(id);
            String key = "gogo:cluster:v1:session:" + hash;
            assertEquals(List.of("SET", key, "7", "NX", "EX", "60"), sent.get(0));
            assertEquals(List.of("GETEX", key, "EX", "60"), sent.get(1));
            assertEquals(List.of("GET", key), sent.get(2));
            assertEquals(List.of("GET", key), sent.get(3));
            assertEquals(List.of("DEL", key), sent.get(4));
            assertEquals(List.of("PUBLISH", "gogo:cluster:v1:events", "revoke:" + hash), sent.get(5));
            when(pools.constructed().getFirst().getResource()).thenThrow(new JedisConnectionException("offline"));
            assertThrows(ClusterUnavailableException.class, () -> store.find(id, 60));
            assertThrows(ClusterUnavailableException.class, () -> store.isCurrent(id, 7));
            assertDoesNotThrow(() -> store.publish("{}"));
            store.close();
        }
    }
}
