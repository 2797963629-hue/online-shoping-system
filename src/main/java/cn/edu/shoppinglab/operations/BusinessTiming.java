package cn.edu.shoppinglab.operations;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.UrlPathHelper;

@Component
final class BusinessTiming extends OncePerRequestFilter {
    static final String BUSINESS = BusinessTiming.class.getName() + ".business";
    private final OperationsWindow window;

    BusinessTiming(OperationsWindow window) { this.window = window; }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = UrlPathHelper.defaultInstance.getPathWithinApplication(request);
        if (path.equals(OperationsController.PATH) || path.equals(CacheMetricsController.PATH)
                || path.equals("/api/events")) return true;
        return !(path.startsWith("/api/") || path.equals("/products") || path.startsWith("/products/"));
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        // 在 MVC 选路前开始，包含 405、415 等未进入控制器的请求。
        long start = window.now();
        request.setAttribute(BUSINESS, Boolean.TRUE);
        boolean completed = false;
        try {
            chain.doFilter(request, response);
            completed = true;
        } finally {
            request.removeAttribute(BUSINESS);
            // 未处理的异常要到容器错误分派时才设置 500，不重复统计该分派。
            window.request(start, completed ? response.getStatus() : 500);
        }
    }
}
