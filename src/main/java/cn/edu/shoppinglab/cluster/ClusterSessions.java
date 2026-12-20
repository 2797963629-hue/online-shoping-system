package cn.edu.shoppinglab.cluster;

import cn.edu.shoppinglab.common.security.SessionAccess;
import java.time.Duration;
import java.time.temporal.ChronoUnit;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.convert.DurationStyle;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;
import org.springframework.session.MapSession;
import org.springframework.session.SessionRepository;
import org.springframework.session.web.http.CookieHttpSessionIdResolver;
import org.springframework.session.web.http.DefaultCookieSerializer;
import org.springframework.session.web.http.SessionRepositoryFilter;

/** 只共享用户编号。角色和店铺权限仍由原有业务入口核对。 */
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(name = "shop.cluster.enabled", havingValue = "true")
class ClusterSessions implements SessionRepository<MapSession> {
    private static final String NEW = ClusterSessions.class.getName() + ".new";
    private final ClusterStore store;
    private final Duration timeout;

    ClusterSessions(ClusterStore store, Environment environment) {
        this.store = store;
        timeout = DurationStyle.detectAndParse(
                environment.getProperty("server.servlet.session.timeout", "30m"), ChronoUnit.SECONDS);
        if (timeout.toSeconds() <= 0) throw new IllegalArgumentException("集群会话超时须至少为 1 秒");
    }

    @Bean
    ClusterSessionFilter clusterSessionFilter(Environment environment) {
        var cookies = new DefaultCookieSerializer();
        cookies.setCookieName(environment.getProperty("server.servlet.session.cookie.name", "JSESSIONID"));
        cookies.setUseBase64Encoding(false);
        var resolver = new CookieHttpSessionIdResolver();
        resolver.setCookieSerializer(cookies);
        var sessions = new SessionRepositoryFilter<>(this);
        sessions.setHttpSessionIdResolver(resolver);
        return new ClusterSessionFilter(store, sessions);
    }

    @Override
    public MapSession createSession() {
        var session = new MapSession();
        session.setMaxInactiveInterval(timeout);
        session.setAttribute(NEW, true);
        return session;
    }

    @Override
    public MapSession findById(String id) {
        Long user = store.find(id, timeout.toSeconds());
        if (user == null) return null;
        var session = new MapSession(id);
        session.setMaxInactiveInterval(timeout);
        session.setAttribute(SessionAccess.USER_ID, user);
        return session;
    }

    @Override
    public void save(MapSession session) {
        // 旧会话只在读取时原子续期，迟到的响应不得重新创建已注销、已过期的键。
        if (Boolean.TRUE.equals(session.getAttribute(NEW))
                && session.getAttribute(SessionAccess.USER_ID) instanceof Long user) {
            // 写入结果不明时，响应提交或过滤器 finally 均不可重试创建同一会话。
            session.removeAttribute(NEW);
            store.create(session.getId(), user, timeout.toSeconds());
        }
    }

    @Override
    public void deleteById(String id) {
        store.delete(id);
    }
}
