package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.account.AccountMapper;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpSessionEvent;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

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

    private RecordingEmitter storefront(MockHttpSession session, String... expected) throws IOException {
        var accounts = mock(AccountMapper.class);
        when(accounts.profile(7)).thenReturn(Optional.of(new AccountMapper.Profile(7, "buyer", "customer")));
        when(accounts.hasRole(7, "customer")).thenReturn(true);
        var controller = new EventController(new SessionAccess(accounts), null, streams);
        var request = new MockHttpServletRequest();
        session.setAttribute(SessionAccess.USER_ID, 7L);
        request.setSession(session);
        if (expected.length > 0) request.addParameter("expectedUserId", expected);
        return (RecordingEmitter) controller.subscribe("storefront", request, new MockHttpServletResponse());
    }

    @Test
    void countIncludesGuestsAndCountsEachCombinedConnectionOnlyOnce() throws Exception {
        var session = new MockHttpSession();
        open(Audience.CATALOG, null);
        storefront(session, "7");
        storefront(session, "7");
        open(Audience.merchant(7), session);
        assertEquals(4, streams.activeStreams());
        streams.sessionDestroyed(new HttpSessionEvent(session));
        streams.sessionDestroyed(new HttpSessionEvent(session));
        assertEquals(1, streams.activeStreams());
    }

    @Test
    void storefrontRejectsAStaleIdentityAndRequiresOnePositiveId() {
        var session = new MockHttpSession();
        var stale = assertThrows(ResponseStatusException.class, () -> storefront(session, "8"));
        assertEquals(HttpStatus.FORBIDDEN, stale.getStatusCode());
        for (var invalid : List.of(new String[0], new String[]{"7", "7"}, new String[]{""},
                new String[]{"+7"}, new String[]{"0"}, new String[]{"9223372036854775808"})) {
            var error = assertThrows(ResponseStatusException.class, () -> storefront(session, invalid));
            assertEquals(HttpStatus.BAD_REQUEST, error.getStatusCode());
        }
    }

    @Test
    void storefrontCombinesPendingCatalogAndPrivateTopicsOnOneWriter() throws Exception {
        var client = storefront(new MockHttpSession(), "7");
        client.release = new CountDownLatch(1);
        streams.publish(Map.of(Audience.customer(7), Set.of("orders")));
        try {
            assertTrue(client.started.await(3, TimeUnit.SECONDS));
            streams.publish(CHANGE);
            catalogRound();
            streams.publish(Map.of(Audience.customer(7), Set.of("cart"), Audience.customer(8), Set.of("messages")));
        } finally {
            client.release.countDown();
        }
        assertEquals(Set.of("orders"), client.next());
        assertEquals(Set.of("catalog", "cart"), client.next());
        for (int i = 0; i < 15; i++) streams.heartbeat();
        assertEquals("keepalive", client.next());
        assertTrue(client.received.isEmpty());
    }

    @Test
    void storefrontClosesEveryTabInTheExpiredSessionAndRechecksIdentityOnCatalogWrites() throws Exception {
        var session = new MockHttpSession();
        var first = storefront(session, "7");
        var second = storefront(session, "7");
        var other = new MockHttpSession();
        var survivor = storefront(other, "7");
        streams.sessionDestroyed(new HttpSessionEvent(session));
        assertTrue(first.closed.await(3, TimeUnit.SECONDS));
        assertTrue(second.closed.await(3, TimeUnit.SECONDS));
        streams.publish(CHANGE);
        catalogRound();
        assertEquals(Set.of("catalog"), survivor.next());
        streams.publish(Map.of(Audience.customer(7), Set.of("messages")));
        assertEquals(Set.of("messages"), survivor.next());
        assertTrue(first.received.isEmpty());
        assertTrue(second.received.isEmpty());
        other.setAttribute(SessionAccess.USER_ID, 8L);
        streams.publish(CHANGE);
        catalogRound();
        assertTrue(survivor.closed.await(3, TimeUnit.SECONDS));
        assertTrue(survivor.received.isEmpty());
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
    void evenTheFirstBurstIsSpreadAcrossTicksWhenManyClientsAreConnected() throws Exception {
        var first = open(Audience.CATALOG, null);
        for (int i = 1; i < 8; i++) open(Audience.CATALOG, null);
        var later = open(Audience.CATALOG, null);
        for (int i = 9; i < 1601; i++) open(Audience.CATALOG, null);
        streams.publish(CHANGE);
        streams.broadcastCatalog();
        assertEquals(Set.of("catalog"), first.next());
        // 旧版把第 1、9 位同时推送。现在第 9 个分组应留给下一次调度。
        for (int i = 0; i < 15; i++) streams.heartbeat();
        assertEquals("keepalive", later.next());
        catalogRound();
        assertEquals(Set.of("catalog"), later.next());
    }

    @Test
    void aBusyCatalogGroupKeepsTheLatestVersionWithoutDelayingPrivateTopics() throws Exception {
        var client = storefront(new MockHttpSession(), "7");
        // 每组 101 人时一次只处理一组。64 次轮询后仍需补发最后一次更新。
        for (int i = 1; i < 6464; i++) open(Audience.CATALOG, null);
        streams.publish(CHANGE);
        catalogRound();
        assertEquals(Set.of("catalog"), client.next());
        for (int i = 0; i < 30; i++) streams.publish(CHANGE);
        catalogRound();
        streams.publish(Map.of(Audience.customer(7), Set.of("orders")));
        assertEquals(Set.of("orders"), client.next());
        // 即使没有后续写入，也必须补发被合并的最后一版。
        for (int i = 0; i < 7; i++) catalogRound();
        assertEquals(Set.of("catalog"), client.next());
        catalogRound();
        for (int i = 0; i < 15; i++) streams.heartbeat();
        assertEquals("keepalive", client.next());
        streams.publish(CHANGE);
        for (int i = 0; i < 8; i++) catalogRound();
        assertEquals(Set.of("catalog"), client.next());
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
