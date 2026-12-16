package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpSession;
import jakarta.servlet.http.HttpSessionEvent;
import jakarta.servlet.http.HttpSessionListener;
import java.io.IOException;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.http.MediaType;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@Component
class EventStreams implements HttpSessionListener {
    private final Set<Connection> clients = ConcurrentHashMap.newKeySet();

    SseEmitter open(Audience audience, HttpSession session, long user) throws IOException {
        var client = new Connection(audience, session, user);
        var emitter = client.emitter;
        emitter.onCompletion(client::remove);
        emitter.onTimeout(client::remove);
        emitter.onError(error -> client.remove());
        // 预先排入握手事件，MVC 初始化响应时立即刷出，空闲时也能触发 onopen。
        emitter.send(SseEmitter.event().name("ready").data("{}"));
        clients.add(client);
        if (!client.valid()) client.close();
        return emitter;
    }

    void publish(Map<Audience, Set<String>> changes) {
        for (var client : clients) {
            var topics = changes.get(client.audience);
            if (topics != null) client.enqueue(topics);
        }
    }

    @Scheduled(fixedDelay=15000)
    public void heartbeat() {
        for (var client : clients) client.enqueue(Set.of());
    }

    @Override
    public void sessionDestroyed(HttpSessionEvent event) {
        String id = event.getSession().getId();
        for (var client : clients) {
            if (id.equals(client.sessionId)) client.close();
        }
    }

    private final class Connection {
        final SseEmitter emitter = new SseEmitter(0L);
        final Audience audience;
        final HttpSession session;
        final String sessionId;
        final long user;
        private final Set<String> pending = new LinkedHashSet<>();
        private boolean sending;

        Connection(Audience audience, HttpSession session, long user) {
            this.audience = audience;
            this.session = session;
            this.sessionId = session == null ? null : session.getId();
            this.user = user;
        }

        boolean valid() {
            if (session == null) return true;
            try {
                return Long.valueOf(user).equals(session.getAttribute(SessionAccess.USER_ID));
            } catch (IllegalStateException expired) {
                return false;
            }
        }

        void remove() { clients.remove(this); }

        void close() {
            if (clients.remove(this)) Thread.startVirtualThread(emitter::complete);
        }

        // 每条连接最多一个写任务。慢连接只积累尚未刷出的主题，业务线程不等待网络。
        synchronized void enqueue(Set<String> topics) {
            pending.addAll(topics);
            if (sending) return;
            sending = true;
            Thread.startVirtualThread(this::drain);
        }

        private void drain() {
            try {
                while (clients.contains(this) && valid()) {
                    Set<String> topics;
                    synchronized (this) {
                        topics = new LinkedHashSet<>(pending);
                        pending.clear();
                    }
                    if (topics.isEmpty()) {
                        emitter.send(SseEmitter.event().comment("keepalive"));
                    } else {
                        emitter.send(SseEmitter.event().name("change")
                                .data(Map.of("topics", topics), MediaType.APPLICATION_JSON));
                    }
                    synchronized (this) {
                        if (pending.isEmpty()) {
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
