package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.cluster.ClusterStore;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.product.CatalogCache;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionSynchronizationUtils;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ClusterEventsTest {
    private static final class Client extends SseEmitter {
        final LinkedBlockingQueue<Object> events = new LinkedBlockingQueue<>();

        @Override public void send(SseEventBuilder builder) {
            for (var part : builder.build()) {
                if (MediaType.APPLICATION_JSON.equals(part.getMediaType())) events.add(EventStreamsTest.decode(part.getData()));
                else if (part.getData().toString().contains(":keepalive")) events.add("heartbeat");
            }
        }

        @Override public void complete() { events.add("closed"); }
        Object next() throws InterruptedException { return events.poll(3, TimeUnit.SECONDS); }
    }

    private static final class Node implements AutoCloseable {
        final AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext();
        final ClusterStore store = mock(ClusterStore.class);
        final EventStreams streams = new EventStreams() {
            @Override SseEmitter newEmitter() { return new Client(); }
        };
        final LinkedBlockingQueue<String> published = new LinkedBlockingQueue<>();
        Consumer<String> receive, revoke;
        Runnable disconnect;

        Node() {
            when(store.ready()).thenReturn(true);
            when(store.isCurrent(anyString(), anyLong())).thenReturn(true);
            doAnswer(call -> {
                receive = call.getArgument(0);
                revoke = call.getArgument(1);
                disconnect = call.getArgument(2);
                return null;
            }).when(store).listen(any(), any(), any());
            doAnswer(call -> { published.add(call.getArgument(0)); return null; }).when(store).publish(anyString());
            context.registerBean(ClusterStore.class, () -> store);
            context.registerBean(EventStreams.class, () -> streams);
            context.refresh();
        }

        Client open(Audience audience, MockHttpSession session) throws Exception {
            if (session != null) session.setAttribute(SessionAccess.USER_ID, 7L);
            return (Client) streams.open(audience, session, session == null ? 0 : 7);
        }

        void heartbeat() {
            for (int i = 0; i < 15; i++) streams.heartbeat();
        }

        @Override public void close() { context.close(); }
    }

    @Test
    void stockChangesFallBackToTopicsOnlyOnBothClusterNodes() throws Exception {
        try (var a = new Node(); var b = new Node()) {
            var local = a.open(Audience.CATALOG, null);
            var remote = b.open(Audience.CATALOG, null);
            a.streams.publish(Map.of(Audience.CATALOG, Set.of("catalog")), Set.of(11L), 0);
            String payload = a.published.poll();
            assertNotNull(payload);
            assertFalse(payload.contains("stockIds"));
            b.receive.accept(payload);
            a.streams.broadcastCatalog();
            b.streams.broadcastCatalog();
            var full = Map.of("topics", Set.of("catalog"));
            assertEquals(full, local.next());
            assertEquals(full, remote.next());
            assertTrue(b.published.isEmpty());
        }
    }

    @Test
    void commitDeliversOnceLocallyAndOnlyToTheMatchingRemoteAudience() throws Exception {
        try (var a = new Node(); var b = new Node()) {
            var local = a.open(Audience.customer(7), new MockHttpSession());
            var remote = b.open(Audience.customer(7), new MockHttpSession());
            var shop = b.open(Audience.merchant(7), new MockHttpSession());
            var changes = new ChangeEvents(mock(ChangeMapper.class), a.streams, new CatalogCache(false));
            TransactionSynchronizationManager.initSynchronization();
            try {
                changes.cart(7);
                changes.profile(7);
                assertTrue(a.published.isEmpty());
                TransactionSynchronizationUtils.triggerAfterCommit();
            } finally {
                TransactionSynchronizationManager.clearSynchronization();
            }
            var expected = Map.of("topics", Set.of("cart", "profile"));
            assertEquals(expected, local.next());
            String payload = a.published.poll();
            assertNotNull(payload);
            a.receive.accept(payload);
            b.receive.accept(payload);
            assertEquals(expected, remote.next());
            assertTrue(b.published.isEmpty());
            a.heartbeat();
            b.heartbeat();
            assertEquals("heartbeat", local.next());
            assertEquals("heartbeat", shop.next());
        }
    }

    @Test
    void malformedOrCrossScopeTopicsCannotReachClients() throws Exception {
        try (var node = new Node()) {
            var client = node.open(Audience.customer(7), new MockHttpSession());
            var admin = node.open(Audience.ADMIN, new MockHttpSession());
            assertNotNull(node.receive);
            for (String invalid : List.of("not-json", "{}", "null",
                    frame("customer", "7", "cart\",\"platform"), frame("customer", "\"7\"", "orders"),
                    frame("customer", "7.1", "cart"), frame("admin", "7", "orders"),
                    frame("admin", "0", "profile"), frame("other", "0", "orders"))) {
                node.receive.accept(invalid);
            }
            node.heartbeat();
            assertEquals("heartbeat", client.next());
            assertEquals("heartbeat", admin.next());
            node.receive.accept(frame("admin", "0", "orders"));
            assertEquals(Map.of("topics", Set.of("orders")), admin.next());
        }
    }

    private static String frame(String scope, String id, String topics) {
        return """
                {"source":"f797c0bb-1e55-43a2-8a81-23af4e773a50","scope":"%s","id":%s,"topics":["%s"]}
                """.formatted(scope, id, topics);
    }

    @Test
    void staleSessionSnapshotCannotAuthorizeWritesCatalogOrHeartbeats() throws Exception {
        try (var node = new Node()) {
            var session = new MockHttpSession();
            var customer = node.open(Audience.customer(7), session);
            var combined = (Client) node.streams.openStorefront(session, 7);
            var idle = node.open(Audience.ADMIN, session);
            when(node.store.isCurrent(session.getId(), 7L)).thenReturn(false);
            node.streams.publish(Map.of(Audience.CATALOG, Set.of("catalog")));
            node.streams.broadcastCatalog();
            assertEquals("closed", combined.next());
            node.streams.publish(Map.of(Audience.customer(7), Set.of("cart")));
            assertEquals("closed", customer.next());
            node.heartbeat();
            assertEquals("closed", idle.next());
        }
    }

    @Test
    void revocationClosesOnlyThatSessionAndSubscriptionFailureRequiresReconnection() throws Exception {
        try (var node = new Node()) {
            var session = new MockHttpSession();
            var tab = node.open(Audience.customer(7), session);
            var shop = node.open(Audience.merchant(8), session);
            var survivor = node.open(Audience.customer(7), new MockHttpSession());
            var guest = node.open(Audience.CATALOG, null);
            assertNotNull(node.revoke);
            node.revoke.accept(ClusterStore.fingerprint(session.getId()));
            assertEquals("closed", tab.next());
            assertEquals("closed", shop.next());
            assertEquals(2, node.streams.activeStreams());
            when(node.store.ready()).thenReturn(false);
            node.disconnect.run();
            assertEquals("closed", survivor.next());
            assertEquals("closed", guest.next());
            assertEquals(0, node.streams.activeStreams());
            var unavailable = assertThrows(ResponseStatusException.class, () -> node.open(Audience.CATALOG, null));
            assertEquals(HttpStatus.SERVICE_UNAVAILABLE, unavailable.getStatusCode());
            when(node.store.ready()).thenReturn(true);
            node.open(Audience.CATALOG, null);
            assertEquals(1, node.streams.activeStreams());
        }
    }
}
