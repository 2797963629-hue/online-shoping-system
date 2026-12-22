package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.account.AccountMapper;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.product.CatalogCache;
import jakarta.servlet.http.HttpSessionEvent;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.stream.Collectors;
import java.util.stream.LongStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.core.ParameterNameDiscoverer;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerAdapter;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import tools.jackson.databind.json.JsonMapper;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class EventStreamsTest {
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private record Change(Set<String> topics, Set<Long> stockIds) {}

    static Map<?, ?> decode(Object message) {
        if (message instanceof Map<?, ?> map) return map;
        var change = JSON.readValue(assertInstanceOf(byte[].class, message), Change.class);
        return change.stockIds() == null ? Map.of("topics", change.topics())
                : Map.of("topics", change.topics(), "stockIds", change.stockIds());
    }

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
                if (MediaType.APPLICATION_JSON.equals(data.getMediaType())) {
                    started.countDown();
                    try {
                        if (release != null && !release.await(3, TimeUnit.SECONDS))
                            throw new IOException("等待模拟网络恢复超时");
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new IOException(e);
                    }
                    received.add(data.getData());
                } else if (data.getData().toString().contains(":keepalive")) received.add("keepalive");
            }
        }

        @Override public void complete() { closed.countDown(); }

        Object next() throws InterruptedException {
            var message = received.poll(3, TimeUnit.SECONDS);
            return message == null || "keepalive".equals(message) ? message : decode(message).get("topics");
        }

        Map<?, ?> frame() throws InterruptedException {
            return decode(received.poll(3, TimeUnit.SECONDS));
        }
    }

    private RecordingEmitter open(Audience audience, MockHttpSession session) throws IOException {
        if (session != null) session.setAttribute(SessionAccess.USER_ID, 7L);
        return (RecordingEmitter) streams.open(audience, session, session == null ? 0 : 7);
    }

    private void catalogRound() {
        for (int i = 0; i < 8; i++) streams.broadcastCatalog();
    }

    private ChangeEvents publicStock() {
        var mapper = mock(ChangeMapper.class);
        when(mapper.publicProduct(anyLong(), anyBoolean(), anyBoolean())).thenReturn(true);
        when(mapper.visibleStock(anySet())).thenAnswer(call -> call.getArgument(0));
        return new ChangeEvents(mapper, streams, new CatalogCache(false));
    }

    @Test
    void invalidHintsAndUnknownVersionsAlwaysFallBackToTopicsOnly() throws Exception {
        var client = open(Audience.CATALOG, null);
        for (var invalid : List.of(Set.of(0L), Set.of(-1L), Set.of(9_007_199_254_740_992L),
                LongStream.rangeClosed(1, 65).boxed().collect(Collectors.toSet()))) {
            streams.publish(CHANGE, invalid, streams.catalogVersion());
            catalogRound();
            assertEquals(Map.of("topics", Set.of("catalog")), client.frame());
        }
        streams.publish(CHANGE, Set.of(1L), streams.catalogVersion() + 1);
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog")), client.frame());
        streams.publish(CHANGE, null, streams.catalogVersion());
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog")), client.frame());
    }

    @Test
    void overflowFallsBackOnlyForGroupsMissingPartOfTheUnion() throws Exception {
        var early = open(Audience.CATALOG, null);
        streams.publish(CHANGE, Set.of(1L), 0);
        var late = open(Audience.CATALOG, null);
        var ids = LongStream.rangeClosed(2, 65).boxed().collect(Collectors.toSet());
        for (var id : ids) streams.publish(CHANGE, Set.of(id), streams.catalogVersion());
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog")), early.frame());
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", ids), late.frame());
        var last = Set.of(9_007_199_254_740_991L);
        streams.publish(CHANGE, last, streams.catalogVersion());
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", last), early.frame());
    }

    @Test
    void aLateStockCommitCannotCascadeFullRefreshesIntoAlreadyRecheckedChanges() throws Exception {
        var client = open(Audience.CATALOG, null);
        long before = streams.catalogVersion();
        streams.publish(CHANGE);
        long rechecked = streams.catalogVersion();
        streams.publish(CHANGE, Set.of(11L), before);
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog")), client.frame());
        streams.publish(CHANGE, Set.of(12L), rechecked);
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(12L)), client.frame());
    }

    @Test
    void catalogEncodesOncePerGroupAndReusesTheFullNotification() throws Exception {
        var mapper = spy(JSON);
        var source = new EventStreams(mapper) {
            @Override SseEmitter newEmitter() { return new RecordingEmitter(); }
        };
        var first = (RecordingEmitter) source.open(Audience.CATALOG, null, 0);
        for (int i = 1; i < 64; i++) source.open(Audience.CATALOG, null, 0);
        var sameGroup = (RecordingEmitter) source.open(Audience.CATALOG, null, 0);
        source.publish(CHANGE, Set.of(11L), 0);
        source.broadcastCatalog();
        assertEquals(first.frame(), sameGroup.frame());
        // 首轮只派发 8 组，第一组有两个连接。全量通知在实例内只编码一次。
        verify(mapper, times(8)).writeValueAsBytes(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(11L)));
        source.publish(CHANGE);
        for (int i = 0; i < 8; i++) source.broadcastCatalog();
        assertEquals(first.frame(), sameGroup.frame());
        verify(mapper).writeValueAsBytes(Map.of("topics", Set.of("catalog")));
    }

    @Test
    void mvcWritesOneUtf8JsonObjectPerChange() throws Exception {
        var sent = new LinkedBlockingQueue<Boolean>();
        var source = new EventStreams() {
            @Override SseEmitter newEmitter() {
                return new SseEmitter() {
                    @Override public void send(SseEventBuilder event) throws IOException {
                        super.send(event);
                        sent.add(true);
                    }
                };
            }
        };
        var accounts = mock(AccountMapper.class);
        when(accounts.profile(7)).thenReturn(Optional.of(new AccountMapper.Profile(7, "buyer", "customer")));
        when(accounts.hasRole(7, "customer")).thenReturn(true);
        var mvc = MockMvcBuilders.standaloneSetup(new EventController(new SessionAccess(accounts), null, source)).build();
        var result = mvc.perform(get("/api/events").param("scope", "storefront")
                        .param("expectedUserId", "7").sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(status().isOk()).andExpect(request().asyncStarted()).andReturn();
        try {
            assertEquals(true, sent.poll(3, TimeUnit.SECONDS));
            source.publish(CHANGE, Set.of(11L), 0);
            source.broadcastCatalog();
            assertEquals(true, sent.poll(3, TimeUnit.SECONDS));
            source.publish(CHANGE);
            for (int i = 0; i < 8; i++) source.broadcastCatalog();
            assertEquals(true, sent.poll(3, TimeUnit.SECONDS));
            var special = Set.of("购go \"退货\"\\申请\r\n下一行");
            source.publish(Map.of(Audience.customer(7), special));
            assertEquals(true, sent.poll(3, TimeUnit.SECONDS));
            var expected = "event:ready\ndata: {}\n\n";
            for (var body : List.of(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(11L)),
                    Map.of("topics", Set.of("catalog")), Map.of("topics", special))) {
                expected += "event:change\ndata: " + JSON.writeValueAsString(body) + "\n\n";
            }
            assertArrayEquals(expected.getBytes(StandardCharsets.UTF_8), result.getResponse().getContentAsByteArray());
        } finally {
            result.getRequest().getAsyncContext().complete();
        }
    }

    @Test
    void sameCatalogGroupGetsEncodedJsonWithIsolatedWriteBuffers() throws Exception {
        var first = open(Audience.CATALOG, null);
        for (int i = 1; i < 64; i++) open(Audience.CATALOG, null);
        var sameGroup = open(Audience.CATALOG, null);
        streams.publish(CHANGE, Set.of(11L), 0);
        catalogRound();
        var a = assertInstanceOf(byte[].class, first.received.poll(3, TimeUnit.SECONDS));
        var b = assertInstanceOf(byte[].class, sameGroup.received.poll(3, TimeUnit.SECONDS));
        assertArrayEquals(a, b);
        a[0] = 0;
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(11L)), decode(b));
        streams.publish(CHANGE);
        catalogRound();
        var full = assertInstanceOf(byte[].class, first.received.poll(3, TimeUnit.SECONDS));
        full[0] = 0;
        assertEquals(Map.of("topics", Set.of("catalog")), sameGroup.frame());
        streams.publish(CHANGE);
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog")), first.frame());
    }

    @Test
    void stockFramesMergeDistinctChangesAndStartAtSubscription() throws Exception {
        var changes = publicStock();
        var early = open(Audience.CATALOG, null);
        changes.stock(3, 11, 3, 2);
        var late = open(Audience.CATALOG, null);
        changes.stock(3, 12, 1, 2);
        changes.stock(3, 12, 2, 3);
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(11L, 12L)), early.frame());
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(12L)), late.frame());
    }

    @Test
    void slowStorefrontKeepsStockUnionAndPrivateTopicsInOneFrame() throws Exception {
        var changes = publicStock();
        var client = storefront(new MockHttpSession(), "7");
        client.release = new CountDownLatch(1);
        changes.cart(7);
        try {
            assertTrue(client.started.await(3, TimeUnit.SECONDS));
            changes.stock(3, 11, 2, 1);
            catalogRound();
            changes.profile(7);
            changes.stock(3, 12, 2, 3);
            catalogRound();
        } finally {
            client.release.countDown();
        }
        assertEquals(Map.of("topics", Set.of("cart")), client.frame());
        assertEquals(Map.of("topics", Set.of("catalog", "profile"), "stockIds", Set.of(11L, 12L)), client.frame());
    }

    @ParameterizedTest
    @ValueSource(strings = {"overflow", "full", "queued", "queuedPublic"})
    void slowWriterCannotLeakPartialOrOutdatedStockIds(String reason) throws Exception {
        var client = storefront(new MockHttpSession(), "7");
        client.release = new CountDownLatch(1);
        streams.publish(Map.of(Audience.customer(7), Set.of("cart")));
        try {
            assertTrue(client.started.await(3, TimeUnit.SECONDS));
            var ids = LongStream.rangeClosed(1, 64).boxed().collect(Collectors.toSet());
            streams.publish(CHANGE, ids, streams.catalogVersion());
            catalogRound();
            if (reason.equals("overflow")) streams.publish(CHANGE, Set.of(65L), streams.catalogVersion());
            else streams.publish(CHANGE);
            // queued 模拟下架已提交，但该组尚未轮到第二次派发。
            if (!reason.startsWith("queued")) {
                catalogRound();
                streams.publish(CHANGE, Set.of(66L), streams.catalogVersion());
                catalogRound();
            }
            if (!reason.equals("queuedPublic")) streams.publish(Map.of(Audience.customer(7), Set.of("profile")));
        } finally {
            client.release.countDown();
        }
        assertEquals(Map.of("topics", Set.of("cart")), client.frame());
        var topics = reason.equals("queuedPublic") ? Set.of("catalog") : Set.of("catalog", "profile");
        assertEquals(Map.of("topics", topics), client.frame());
    }

    @Test
    void groupsConsumeTheirOwnDeltaAndFullChangesCannotBeNarrowed() throws Exception {
        var changes = publicStock();
        var first = open(Audience.CATALOG, null);
        for (int i = 1; i < 8; i++) open(Audience.CATALOG, null);
        var ninth = open(Audience.CATALOG, null);
        changes.stock(3, 11, 2, 0);
        streams.broadcastCatalog();
        assertEquals(Map.of("topics", Set.of("catalog")), first.frame());
        changes.stock(3, 12, 2, 3);
        catalogRound();
        assertEquals(Map.of("topics", Set.of("catalog")), ninth.frame());
        assertEquals(Map.of("topics", Set.of("catalog"), "stockIds", Set.of(12L)), first.frame());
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
    void storefrontHandshakeDoesNotDependOnParameterNameDiscovery() throws Exception {
        var accounts = mock(AccountMapper.class);
        when(accounts.profile(7)).thenReturn(Optional.of(new AccountMapper.Profile(7, "buyer", "customer")));
        when(accounts.hasRole(7, "customer")).thenReturn(true);
        var controller = new EventController(new SessionAccess(accounts), null, new EventStreams());
        var mvc = MockMvcBuilders.standaloneSetup(controller).build();
        var adapter = mvc.getDispatcherServlet().getWebApplicationContext().getBean(RequestMappingHandlerAdapter.class);
        adapter.setParameterNameDiscoverer(mock(ParameterNameDiscoverer.class));
        var result = mvc.perform(get("/api/events").param("scope", "storefront")
                        .param("expectedUserId", "7").sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(status().isOk()).andExpect(request().asyncStarted()).andReturn();
        assertTrue(result.getResponse().getContentAsString().contains("event:ready"));
        result.getRequest().getAsyncContext().complete();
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
