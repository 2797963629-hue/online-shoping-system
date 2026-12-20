package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.cluster.ClusterStore;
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
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@Component
public class EventStreams implements HttpSessionListener {
    private final Map<Audience, Set<Connection>> recipients = new ConcurrentHashMap<>();
    private final Map<String, Set<Connection>> sessions = new ConcurrentHashMap<>();
    private final AtomicInteger sequence = new AtomicInteger();
    private final AtomicInteger catalogSequence = new AtomicInteger();
    private final AtomicLong catalogVersion = new AtomicLong();
    @org.springframework.beans.factory.annotation.Autowired(required = false)
    private CatalogPacing pacing;
    private static final int GROUPS_PER_TICK = 8;
    private static final int CLIENTS_PER_TICK = 200;
    private final List<CatalogGroup> catalog = IntStream.range(0, 64).mapToObj(i -> new CatalogGroup()).toList();
    private final List<Set<Connection>> heartbeats = IntStream.range(0, 15)
            .<Set<Connection>>mapToObj(i -> ConcurrentHashMap.newKeySet()).toList();
    private int nextCatalog, nextHeartbeat;
    private ClusterEvents cluster;

    @Autowired(required = false)
    void connect(ClusterStore store) {
        cluster = new ClusterEvents(store, this::deliver);
        store.listen(cluster::receive, this::revoke, this::disconnect);
    }

    // Pub/Sub 不回放断线期间的消息。关闭所有流，让浏览器重连时重新校准。
    private void disconnect() {
        for (var group : heartbeats) for (var client : group) client.close();
    }

    private void requireSubscription() {
        if (cluster != null && !cluster.store.ready())
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE);
    }

    // 组合订阅会同时登记在目录和私有索引中，但每个连接只加入一个心跳组。
    public int activeStreams() {
        return heartbeats.stream().mapToInt(Set::size).sum();
    }

    private static final class CatalogGroup {
        final Set<Connection> clients = ConcurrentHashMap.newKeySet();
        long dispatched;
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
        requireSubscription();
        var client = new Connection(audience, session, user, includeCatalog);
        var emitter = client.emitter;
        emitter.onCompletion(client::remove);
        emitter.onTimeout(client::remove);
        emitter.onError(error -> client.remove());
        // 预先排入握手事件，MVC 初始化响应时立即刷出，空闲时也能触发 onopen。
        emitter.send(SseEmitter.event().name("ready").data("{}"));
        client.register();
        try {
            // 在登记前后都检查，避免断线或注销发生在握手期间却漏掉新连接。
            requireSubscription();
            if (!client.valid()) {
                if (cluster != null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
                client.close();
            }
        } catch (RuntimeException failure) {
            client.close();
            throw failure;
        }
        return emitter;
    }

    void publish(Map<Audience, Set<String>> changes) {
        changes.forEach(this::deliver);
        if (cluster != null) changes.forEach(cluster::publish);
    }

    // 远端通知只做本机派发，不能再次广播。
    private void deliver(Audience audience, Set<String> topics) {
        if (Audience.CATALOG.equals(audience)) {
            catalogVersion.incrementAndGet();
        } else {
            var targets = recipients.get(audience);
            if (targets == null) return;
            var immutable = Set.copyOf(topics);
            for (var client : targets) client.enqueue(immutable);
        }
    }

    // 每轮最多检查 8 组，结束后默认等待 50ms，避免积压时连续追赶调度。
    @Scheduled(fixedDelayString = "#{@catalogPacing.delayMillis()}")
    public void broadcastCatalog() {
        if (pacing != null && !pacing.allow(catalogVersion.get())) return;
        int visited = 0;
        int clients = 0;
        for (int i = 0; i < GROUPS_PER_TICK; i++) {
            var group = catalog.get(nextCatalog);
            int size = group.clients.size();
            if (i > 0 && clients + size > CLIENTS_PER_TICK) break;
            nextCatalog = (nextCatalog + 1) % catalog.size();
            clients += size;
            dispatch(group);
            visited++;
        }
        if (pacing != null) pacing.visited(visited);
    }

    private void dispatch(CatalogGroup group) {
        long version = catalogVersion.get();
        if (version == group.dispatched) return;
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
        revoke(sessionKey(event.getSession().getId()));
    }

    private String sessionKey(String id) {
        return cluster == null ? id : ClusterStore.fingerprint(id);
    }

    private void revoke(String key) {
        for (var client : sessions.getOrDefault(key, Set.of())) client.close();
    }

    private final class Connection {
        final SseEmitter emitter = newEmitter();
        final Audience audience;
        final HttpSession session;
        final String sessionId;
        final String key;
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
            // 集群的 HttpSession 是握手请求快照，异步写入时只能以共享存储为准。
            this.session = cluster == null ? session : null;
            this.sessionId = session == null ? null : session.getId();
            this.key = sessionId == null ? null : sessionKey(sessionId);
            this.user = user;
            int slot = sequence.getAndIncrement();
            this.heartbeatGroup = heartbeats.get(Math.floorMod(slot, heartbeats.size()));
            this.catalogGroup = includeCatalog
                    ? catalog.get(Math.floorMod(catalogSequence.getAndIncrement(), catalog.size())) : null;
            this.joinedVersion = catalogVersion.get();
        }

        synchronized void register() {
            heartbeatGroup.add(this);
            if (key != null) EventStreams.register(sessions, key, this);
            if (catalogGroup != null) catalogGroup.clients.add(this);
            if (!Audience.CATALOG.equals(audience)) EventStreams.register(recipients, audience, this);
        }

        boolean valid() {
            if (sessionId == null) return true;
            if (cluster != null) return cluster.store.isCurrent(sessionId, user);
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
            if (key != null) unregister(sessions, key, this);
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
                while (!closed) {
                    Set<String> topics;
                    synchronized (this) {
                        topics = pending;
                        pending = null;
                    }
                    if (!valid() || closed) break;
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
