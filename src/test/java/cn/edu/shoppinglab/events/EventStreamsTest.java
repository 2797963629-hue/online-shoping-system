package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpSessionEvent;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import static org.junit.jupiter.api.Assertions.*;

class EventStreamsTest {
    private static final Map<Audience, Set<String>> CHANGE = Map.of(Audience.CATALOG, Set.of("catalog"));
    private final EventStreams streams = new EventStreams() {
        @Override SseEmitter newEmitter() { return new RecordingEmitter(); }
    };

    private static final class RecordingEmitter extends SseEmitter {
        final LinkedBlockingQueue<Object> received = new LinkedBlockingQueue<>();
        final CountDownLatch closed = new CountDownLatch(1);
        final CountDownLatch started = new CountDownLatch(1);
        CountDownLatch release;

        @Override public void send(SseEventBuilder builder) throws IOException {
            for (var data : builder.build()) {
                if (data.getData() instanceof Map<?, ?> payload) {
                    started.countDown();
                    try {
                        if (release != null && !release.await(3, TimeUnit.SECONDS))
                            throw new IOException("等待模拟网络恢复超时");
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new IOException(e);
                    }
                    received.add(payload.get("topics"));
                } else if (data.getData().toString().contains(":keepalive")) received.add("keepalive");
            }
        }

        @Override public void complete() { closed.countDown(); }

        Object next() throws InterruptedException {
            return received.poll(3, TimeUnit.SECONDS);
        }
    }

    private RecordingEmitter open(Audience audience, MockHttpSession session) throws IOException {
        if (session != null) session.setAttribute(SessionAccess.USER_ID, 7L);
        return (RecordingEmitter) streams.open(audience, session, session == null ? 0 : 7);
    }

    private void catalogRound() {
        for (int i = 0; i < 8; i++) streams.broadcastCatalog();
    }

    @Test
    void sameUserOnTwoSessionsOnlyLosesTheTerminatedSession() throws Exception {
        var session = new MockHttpSession();
        var first = open(Audience.customer(7), session);
        var second = open(Audience.customer(7), new MockHttpSession());
        var shop = open(Audience.merchant(7), session);
        streams.publish(Map.of(Audience.customer(7), Set.of("orders")));
        assertEquals(Set.of("orders"), first.next());
        assertEquals(Set.of("orders"), second.next());
        streams.sessionDestroyed(new HttpSessionEvent(session));
        assertTrue(first.closed.await(3, TimeUnit.SECONDS));
        assertTrue(shop.closed.await(3, TimeUnit.SECONDS));
        assertTrue(shop.received.isEmpty());
        streams.publish(Map.of(Audience.customer(7), Set.of("cart")));
        assertEquals(Set.of("cart"), second.next());
        assertTrue(first.received.isEmpty());
    }

    @Test
    void catalogMergesBurstsAndSkipsChangesCommittedBeforeSubscription() throws Exception {
        var clients = new ArrayList<RecordingEmitter>();
        for (int i = 0; i < 32; i++) clients.add(open(Audience.CATALOG, null));
        for (int i = 0; i < 500; i++) streams.publish(CHANGE);
        var late = open(Audience.CATALOG, null);
        assertTrue(clients.stream().allMatch(c -> c.received.isEmpty()));
        catalogRound();
        for (var client : clients) assertEquals(Set.of("catalog"), client.next());
        catalogRound();
        for (int i = 0; i < 15; i++) streams.heartbeat();
        assertEquals("keepalive", late.next());
        for (var client : clients) assertEquals("keepalive", client.next());
    }

    @Test
    void heartbeatDuringAnInFlightWriteIsDeliveredOnce() throws Exception {
        var client = open(Audience.CATALOG, null);
        client.release = new CountDownLatch(1);
        streams.publish(CHANGE);
        streams.broadcastCatalog();
        try {
            assertTrue(client.started.await(3, TimeUnit.SECONDS));
            // 同一连接的两次心跳都发生在商品事件写入期间。
            for (int i = 0; i < 30; i++) streams.heartbeat();
        } finally {
            client.release.countDown();
        }
        assertEquals(Set.of("catalog"), client.next());
        assertEquals("keepalive", client.next());
        streams.publish(CHANGE);
        catalogRound();
        assertEquals(Set.of("catalog"), client.next());
    }

    @Test
    void lastCatalogChangeSurvivesAnInFlightWrite() throws Exception {
        var client = open(Audience.CATALOG, null);
        client.release = new CountDownLatch(1);
        streams.publish(CHANGE);
        streams.broadcastCatalog();
        try {
            assertTrue(client.started.await(3, TimeUnit.SECONDS));
            streams.publish(CHANGE);
            catalogRound();
        } finally {
            client.release.countDown();
        }
        assertEquals(Set.of("catalog"), client.next());
        assertEquals(Set.of("catalog"), client.next());
    }

    @Test
    void slowCustomerKeepsAllPendingTopicsAndDoesNotBlockAnotherSession() throws Exception {
        var slow = open(Audience.customer(7), new MockHttpSession());
        var fast = open(Audience.customer(7), new MockHttpSession());
        slow.release = new CountDownLatch(1);
        streams.publish(Map.of(Audience.customer(7), Set.of("orders")));
        try {
            assertTrue(slow.started.await(3, TimeUnit.SECONDS));
            assertEquals(Set.of("orders"), fast.next());
            for (var topic : List.of("cart", "messages", "cart")) {
                streams.publish(Map.of(Audience.customer(7), Set.of(topic)));
                assertEquals(Set.of(topic), fast.next());
            }
        } finally {
            slow.release.countDown();
        }
        assertEquals(Set.of("orders"), slow.next());
        assertEquals(Set.of("cart", "messages"), slow.next());
    }

    @Test
    void sessionSwitchIsCheckedAgainBeforeDelivery() throws Exception {
        var session = new MockHttpSession();
        var client = open(Audience.customer(7), session);
        session.setAttribute(SessionAccess.USER_ID, 8L);
        streams.publish(Map.of(Audience.customer(7), Set.of("messages")));
        assertTrue(client.closed.await(3, TimeUnit.SECONDS));
        assertTrue(client.received.isEmpty());
    }
}
