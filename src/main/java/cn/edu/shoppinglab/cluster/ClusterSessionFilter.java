package cn.edu.shoppinglab.cluster;

import jakarta.servlet.Filter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.UrlPathHelper;

@Order(Ordered.HIGHEST_PRECEDENCE + 50)
final class ClusterSessionFilter extends OncePerRequestFilter {
    private final ClusterStore store;
    private final Filter sessions;

    ClusterSessionFilter(ClusterStore store, Filter sessions) {
        this.store = store;
        this.sessions = sessions;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = UrlPathHelper.defaultInstance.getPathWithinApplication(request);
        if (!path.startsWith("/api/")) return true;
        if (!path.equals("/api/events")) return false;
        String[] scopes = request.getParameterValues("scope");
        return scopes != null && scopes.length == 1 && "catalog".equals(scopes[0]);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        try {
            // 无 Cookie 的登录和注册也要先确认共享会话可用，尤其不能先写入注册信息。
            store.checkAvailable();
            sessions.doFilter(request, response, chain);
        } catch (ServletException | RuntimeException failure) {
            if (response.isCommitted() || !(failure instanceof ClusterUnavailableException
                    || failure.getCause() instanceof ClusterUnavailableException)) throw failure;
            response.reset();
            response.setStatus(HttpServletResponse.SC_SERVICE_UNAVAILABLE);
            response.setHeader("Cache-Control", "no-store");
        }
    }
}
