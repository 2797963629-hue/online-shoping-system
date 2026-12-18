package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpSession;
import jakarta.servlet.http.HttpSessionEvent;
import jakarta.servlet.http.HttpSessionListener;
import java.io.IOException;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;
import org.springframework.http.MediaType;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@Component
class EventStreams implements HttpSessionListener {
    private final Map<Audience, Set<Connection>> recipients = new ConcurrentHashMap<>();
    private final Map<String, Set<Connection>> sessions = new ConcurrentHashMap<>();
    private final AtomicInteger sequence = new AtomicInteger();
    private final AtomicInteger catalogSequence = new AtomicInteger();
    private final AtomicLong catalogVersion = new AtomicLong();
    private final List<CatalogGroup> catalog = IntStream.range(0, 8).mapToObj(i -> new CatalogGroup()).toList();
    private final List<Set<Connection>> heartbeats = IntStream.range(0, 15)
            .<Set<Connection>>mapToObj(i -> ConcurrentHashMap.newKeySet()).toList();
    private int nextCatalog, nextHeartbeat;

    private static final class CatalogGroup {
        // 每组按每轮 200 人摊开反复广播的成本。小组仍每轮发送，大组最多隔 7 轮。
        static final int CLIENTS_PER_ROUND = 200;
        static final int MAX_SKIPPED_ROUNDS = 7;
        final Set<Connection> clients = ConcurrentHashMap.newKeySet();
        long dispatched;
        int skip;
    }

    // 同一个键下的最后一次移除与新连接注册必须串行，不能丢掉刚加入的订阅者。
    private static <K> void register(Map<K, Set<Connection>> index, K key, Connection client) {
        index.compute(key, (k, group) -> {
            if (group == null) group = ConcurrentHashMap.newKeySet();
            group.add(client);
            return group;
        });
    }

    private static <K> void unregister(Map<K, Set<Connection>> index, K key, Connection client) {
        index.computeIfPresent(key, (k, group) -> {
            group.remove(client);
            return group.isEmpty() ? null : group;
        });
    }

    SseEmitter newEmitter() { return new SseEmitter(0L); }

    SseEmitter open(Audience audience, HttpSession session, long user) throws IOException {
        return open(audience, session, user, Audience.CATALOG.equals(audience));
    }

    SseEmitter openStorefront(HttpSession session, long user) throws IOException {
        return open(Audience.customer(user), session, user, true);
    }

    private SseEmitter open(Audience audience, HttpSession session, long user, boolean includeCatalog) throws IOException {
        var client = new Connection(audience, session, user, includeCatalog);
        var emitter = client.emitter;
        emitter.onCompletion(client::remove);
        emitter.onTimeout(client::remove);
        emitter.onError(error -> client.remove());
        // 预先排入握手事件，MVC 初始化响应时立即刷出，空闲时也能触发 onopen。
        emitter.send(SseEmitter.event().name("ready").data("{}"));
        client.register();
        if (!client.valid()) client.close();
        return emitter;
    }

    void publish(Map<Audience, Set<String>> changes) {
        changes.forEach((audience, topics) -> {
            if (Audience.CATALOG.equals(audience)) {
                catalogVersion.incrementAndGet();
            } else {
                var targets = recipients.get(audience);
                if (targets == null) return;
                var immutable = Set.copyOf(topics);
                for (var client : targets) client.enqueue(immutable);
            }
        });
    }

    // 每 50ms 轮询一组。空闲后的首次变更在一轮内派发，持续写入时合并公开通知。
    @Scheduled(fixedDelay=50)
    public void broadcastCatalog() {
        var group = catalog.get(nextCatalog);
        nextCatalog = (nextCatalog + 1) % catalog.size();
        // 无论是否有新变更，每轮都消耗等待时间。保留旧版本号，确保末次变更能发出。
        if (group.skip > 0) {
            group.skip--;
            return;
        }
        long version = catalogVersion.get();
        if (version == group.dispatched) return;
        group.skip = Math.min(CatalogGroup.MAX_SKIPPED_ROUNDS,
                (group.clients.size() - 1) / CatalogGroup.CLIENTS_PER_ROUND);
        var topics = Set.of("catalog");
        for (var client : group.clients) {
            if (client.joinedVersion < version) client.enqueue(topics);
        }
        // 派发期间到来的新版本留给下轮。新连接通过握手校准，不补发订阅之前的事务。
        group.dispatched = version;
    }

    @Scheduled(fixedDelay=1000)
    public void heartbeat() {
        for (var client : heartbeats.get(nextHeartbeat)) client.enqueue(Set.of());
        nextHeartbeat = (nextHeartbeat + 1) % heartbeats.size();
    }

    @Override
    public void sessionDestroyed(HttpSessionEvent event) {
        String id = event.getSession().getId();
        for (var client : sessions.getOrDefault(id, Set.of())) client.close();
    }

    private final class Connection {
        final SseEmitter emitter = newEmitter();
        final Audience audience;
        final HttpSession session;
        final String sessionId;
        final long user;
        final CatalogGroup catalogGroup;
        final long joinedVersion;
        final Set<Connection> heartbeatGroup;
        // null 表示没有待写任务，空集合表示待发心跳。业务事件可以替代尚未发送的心跳。
        private Set<String> pending;
        private boolean sending;
        private volatile boolean closed;

        Connection(Audience audience, HttpSession session, long user, boolean includeCatalog) {
            this.audience = audience;
            this.session = session;
            this.sessionId = session == null ? null : session.getId();
            this.user = user;
            int slot = sequence.getAndIncrement();
            this.heartbeatGroup = heartbeats.get(Math.floorMod(slot, heartbeats.size()));
            this.catalogGroup = includeCatalog
                    ? catalog.get(Math.floorMod(catalogSequence.getAndIncrement(), catalog.size())) : null;
            this.joinedVersion = catalogVersion.get();
        }

        synchronized void register() {
            heartbeatGroup.add(this);
            if (sessionId != null) EventStreams.register(sessions, sessionId, this);
            if (catalogGroup != null) catalogGroup.clients.add(this);
            if (!Audience.CATALOG.equals(audience)) EventStreams.register(recipients, audience, this);
        }

        boolean valid() {
            if (session == null) return true;
            try {
                return Long.valueOf(user).equals(session.getAttribute(SessionAccess.USER_ID));
            } catch (IllegalStateException expired) {
                return false;
            }
        }

        synchronized boolean remove() {
            if (closed) return false;
            closed = true;
            heartbeatGroup.remove(this);
            if (sessionId != null) unregister(sessions, sessionId, this);
            if (catalogGroup != null) catalogGroup.clients.remove(this);
            if (!Audience.CATALOG.equals(audience)) unregister(recipients, audience, this);
            return true;
        }

        void close() {
            if (remove()) Thread.startVirtualThread(emitter::complete);
        }

        // 每条连接最多一个写任务。慢连接只积累尚未刷出的主题，业务线程不等待网络。
        synchronized void enqueue(Set<String> topics) {
            if (closed) return;
            if (pending == null || pending.isEmpty()) pending = topics;
            else if (!pending.containsAll(topics)) {
                pending = new LinkedHashSet<>(pending);
                pending.addAll(topics);
            }
            if (sending) return;
            sending = true;
            Thread.startVirtualThread(this::drain);
        }

        private void drain() {
            try {
                while (!closed && valid()) {
                    Set<String> topics;
                    synchronized (this) {
                        topics = pending;
                        pending = null;
                    }
                    if (topics.isEmpty()) {
                        emitter.send(SseEmitter.event().comment("keepalive"));
                    } else {
                        emitter.send(SseEmitter.event().name("change")
                                .data(Map.of("topics", topics), MediaType.APPLICATION_JSON));
                    }
                    synchronized (this) {
                        if (pending == null) {
                            sending = false;
                            return;
                        }
                    }
                }
                close();
            } catch (IOException disconnected) {
                // Servlet 容器负责 I/O 失败后的异步分派。
                remove();
            } catch (RuntimeException closed) {
                close();
            }
        }
    }
}
