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
import java.util.stream.IntStream;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;
import tools.jackson.databind.json.JsonMapper;

@Component
public class EventStreams implements HttpSessionListener {
    private final Map<Audience, Set<Connection>> recipients = new ConcurrentHashMap<>();
    private final Map<String, Set<Connection>> sessions = new ConcurrentHashMap<>();
    private final AtomicInteger sequence = new AtomicInteger();
    private final AtomicInteger catalogSequence = new AtomicInteger();
    private final CatalogUpdates updates = new CatalogUpdates();
    private final JsonMapper json;
    private final Frame fullCatalog;
    @org.springframework.beans.factory.annotation.Autowired(required = false)
    private CatalogPacing pacing;
    private static final int GROUPS_PER_TICK = 8;
    private static final int CLIENTS_PER_TICK = 200;
    private final List<CatalogGroup> catalog = IntStream.range(0, 64).mapToObj(i -> new CatalogGroup()).toList();
    private final List<Set<Connection>> heartbeats = IntStream.range(0, 15)
            .<Set<Connection>>mapToObj(i -> ConcurrentHashMap.newKeySet()).toList();
    private int nextCatalog, nextHeartbeat;
    private ClusterEvents cluster;

    public EventStreams() {
        this(JsonMapper.builder().build());
    }

    EventStreams(JsonMapper json) {
        this.json = json;
        fullCatalog = new Frame(Set.of("catalog"), Set.of(), 0, json);
    }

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

    // 同一批连接直接共享不可变帧。仅当慢连接仍有消息待发时，才创建合并后的帧。
    private static final class Frame {
        static final Frame HEARTBEAT = new Frame(Set.of(), Set.of(), 0);
        final Set<String> topics;
        final Set<Long> stockIds;
        final long version;
        private final Object payload;

        Frame(Set<String> topics, Set<Long> stockIds, long version) {
            this(topics, stockIds, version, null);
        }

        // 仅预编码分组广播的公共帧。私有及慢连接合并帧仍交给 MVC 按原路径写出。
        Frame(Set<String> topics, Set<Long> stockIds, long version, JsonMapper encoder) {
            this.topics = topics;
            this.stockIds = stockIds;
            this.version = version;
            var data = stockIds.isEmpty() ? Map.of("topics", topics) : Map.of("topics", topics, "stockIds", stockIds);
            payload = encoder == null ? data : encoder.writeValueAsBytes(data);
        }

        Object data() {
            // 不向任一连接暴露共享数组，避免写出组件改动后影响后续订阅者。
            return payload instanceof byte[] bytes ? bytes.clone() : payload;
        }

        Frame merge(Frame next) {
            if (this == HEARTBEAT) return next;
            if (this == next || next == HEARTBEAT) return this;
            var combined = union(topics, next.topics);
            // 私有主题可与目录同帧；任一目录通知缺少精确编号时，全量优先。
            if (!next.topics.contains("catalog")) {
                return combined == topics ? this : new Frame(combined, stockIds, version);
            }
            if (!topics.contains("catalog")) return new Frame(combined, next.stockIds, next.version);
            if (stockIds.isEmpty() || next.stockIds.isEmpty()) return new Frame(combined, Set.of(), 0);
            var ids = union(stockIds, next.stockIds);
            return new Frame(combined, ids.size() <= CatalogUpdates.LIMIT ? ids : Set.of(), version);
        }

        private static <T> Set<T> union(Set<T> left, Set<T> right) {
            if (left.containsAll(right)) return left;
            if (right.containsAll(left)) return right;
            var all = new LinkedHashSet<>(left);
            all.addAll(right);
            return Set.copyOf(all);
        }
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
        publish(changes, Set.of(), 0);
    }

    long catalogVersion() { return updates.version(); }

    void publish(Map<Audience, Set<String>> changes, Set<Long> stockIds, long checkedAt) {
        changes.forEach((audience, topics) -> {
            if (cluster == null && Audience.CATALOG.equals(audience)) updates.record(stockIds, checkedAt);
            else deliver(audience, topics);
        });
        if (cluster != null) changes.forEach(cluster::publish);
    }

    // 远端通知只做本机派发，不能再次广播。
    private void deliver(Audience audience, Set<String> topics) {
        if (Audience.CATALOG.equals(audience)) {
            // 跨节点没有一致的目录版本，发送方与接收方都走全量。
            updates.record(Set.of(), 0);
        } else {
            var targets = recipients.get(audience);
            if (targets == null) return;
            var frame = new Frame(Set.copyOf(topics), Set.of(), 0);
            for (var client : targets) client.enqueue(frame);
        }
    }

    // 每轮最多检查 8 组，结束后默认等待 50ms，避免积压时连续追赶调度。
    @Scheduled(fixedDelayString = "#{@catalogPacing.delayMillis()}")
    public void broadcastCatalog() {
        if (pacing != null && !pacing.allow(updates.version())) return;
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
        long version = updates.version();
        if (version == group.dispatched) return;
        long from = -1;
        Frame frame = null;
        for (var client : group.clients) {
            long since = Math.max(client.joinedVersion, group.dispatched);
            if (since >= version) continue;
            if (since != from) {
                from = since;
                var ids = updates.since(from, version);
                frame = ids.isEmpty() ? fullCatalog : new Frame(fullCatalog.topics, ids, version, json);
            }
            client.enqueue(frame);
        }
        // 派发期间到来的新版本留给下轮。新连接通过握手校准，不补发订阅之前的事务。
        group.dispatched = version;
    }

    @Scheduled(fixedDelay=1000)
    public void heartbeat() {
        for (var client : heartbeats.get(nextHeartbeat)) client.enqueue(Frame.HEARTBEAT);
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
        private Frame pending;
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
            this.joinedVersion = updates.version();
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
        synchronized void enqueue(Frame frame) {
            if (closed) return;
            pending = pending == null ? frame : pending.merge(frame);
            if (sending) return;
            sending = true;
            Thread.startVirtualThread(this::drain);
        }

        private void drain() {
            try {
                while (!closed) {
                    Frame frame;
                    synchronized (this) {
                        frame = pending;
                        pending = null;
                    }
                    if (!valid() || closed) break;
                    if (frame == Frame.HEARTBEAT) {
                        emitter.send(SseEmitter.event().comment("keepalive"));
                    } else {
                        // 等待发送期间可能已发生下架或监管变更。
                        Object data;
                        if (!frame.stockIds.isEmpty() && updates.superseded(frame.version)) {
                            data = frame.topics.equals(fullCatalog.topics) ? fullCatalog.data() : Map.of("topics", frame.topics);
                        } else {
                            data = frame.data();
                        }
                        emitter.send(SseEmitter.event().name("change").data(data, MediaType.APPLICATION_JSON));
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
