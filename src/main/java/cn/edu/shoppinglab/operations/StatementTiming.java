package cn.edu.shoppinglab.operations;

import java.sql.Statement;
import java.util.concurrent.TimeUnit;
import org.apache.ibatis.executor.statement.StatementHandler;
import org.apache.ibatis.plugin.Interceptor;
import org.apache.ibatis.plugin.Intercepts;
import org.apache.ibatis.plugin.Invocation;
import org.apache.ibatis.plugin.Signature;
import org.apache.ibatis.session.ResultHandler;
import org.springframework.stereotype.Component;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

@Component
@Intercepts({
    @Signature(type = StatementHandler.class, method = "query", args = {Statement.class, ResultHandler.class}),
    @Signature(type = StatementHandler.class, method = "queryCursor", args = Statement.class),
    @Signature(type = StatementHandler.class, method = "update", args = Statement.class)
})
final class StatementTiming implements Interceptor {
    private final OperationsWindow window;

    StatementTiming(OperationsWindow window) { this.window = window; }

    @Override
    public Object intercept(Invocation invocation) throws Throwable {
        long start = window.now();
        try {
            return invocation.proceed();
        } finally {
            if (window.now() - start >= TimeUnit.MILLISECONDS.toNanos(200) && inScope()) {
                window.slowStatement();
            }
        }
    }

    // 无请求上下文时保留定时关单等后台 SQL。监控鉴权及 SSE 握手都没有业务标记。
    private static boolean inScope() {
        return !(RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes attributes)
                || attributes.getRequest().getAttribute(BusinessTiming.BUSINESS) != null;
    }
}
