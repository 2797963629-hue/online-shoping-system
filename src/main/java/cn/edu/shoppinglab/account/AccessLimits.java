package cn.edu.shoppinglab.account;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.LinkedHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/** 仅在明确启用时，按直连地址对登录、注册分别计数。 */
@Component
final class AccessLimits implements WebMvcConfigurer {
    private static final int MAX_SOURCES = 8192;
    private final boolean enabled;
    private final int loginLimit;
    private final int registerLimit;

    AccessLimits(Environment env) {
        enabled = env.getProperty("shop.guard.enabled", Boolean.class, false);
        loginLimit = positive(env, "shop.guard.login-per-minute", 10);
        registerLimit = positive(env, "shop.guard.register-per-minute", 5);
    }

    private static int positive(Environment env, String name, int fallback) {
        String text = env.getProperty(name);
        if (text == null) return fallback;
        int value;
        try {
            value = Integer.parseInt(text.strip());
        } catch (NumberFormatException invalid) {
            throw new IllegalArgumentException(name + " 必须是正整数", invalid);
        }
        if (value <= 0) throw new IllegalArgumentException(name + " 必须是正整数");
        return value;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        if (!enabled) return;
        registry.addInterceptor(new Budget(loginLimit, MAX_SOURCES, System::nanoTime)).addPathPatterns("/api/session");
        registry.addInterceptor(new Budget(registerLimit, MAX_SOURCES, System::nanoTime)).addPathPatterns("/api/accounts");
    }

    static final class Budget implements HandlerInterceptor {
        private static final long MINUTE = TimeUnit.MINUTES.toNanos(1);
        private static final long SECOND = TimeUnit.SECONDS.toNanos(1);
        private final int limit;
        private final int capacity;
        private final LongSupplier clock;
        private final LinkedHashMap<String, Window> windows = new LinkedHashMap<>();

        Budget(int limit, int capacity, LongSupplier clock) {
            this.limit = limit;
            this.capacity = capacity;
            this.clock = clock;
        }

        @Override
        public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
            if (!"POST".equals(request.getMethod())) return true;
            long retry = acquire(request.getRemoteAddr());
            if (retry == 0) return true;
            response.setStatus(429);
            response.setHeader("Retry-After", Long.toString(retry));
            response.setHeader("Cache-Control", "no-store");
            return false;
        }

        // 从每个来源的首次请求起算固定一分钟。按创建顺序回收，满载时保留所有尚未到期的预算。
        synchronized long acquire(String source) {
            long now = clock.getAsLong();
            while (!windows.isEmpty() && now - windows.firstEntry().getValue().start >= MINUTE)
                windows.pollFirstEntry();
            Window current = windows.get(source);
            if (current == null) {
                if (windows.size() >= capacity) return windows.firstEntry().getValue().retryAfter(now);
                current = new Window(now);
                windows.put(source, current);
            }
            if (current.used >= limit) return current.retryAfter(now);
            current.used++;
            return 0;
        }

        private static final class Window {
            final long start;
            int used;

            Window(long start) { this.start = start; }

            long retryAfter(long now) {
                return Math.ceilDiv(MINUTE - (now - start), SECOND);
            }
        }
    }
}
