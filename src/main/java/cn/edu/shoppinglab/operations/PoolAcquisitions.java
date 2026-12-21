package cn.edu.shoppinglab.operations;

import com.zaxxer.hikari.HikariDataSource;
import com.zaxxer.hikari.metrics.IMetricsTracker;
import java.util.concurrent.atomic.LongAccumulator;
import java.util.concurrent.atomic.LongAdder;
import javax.sql.DataSource;
import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.stereotype.Component;

/** 连接池全局累计值，包含鉴权、监控查询和后台任务，不计入借到连接后的 SQL 执行时间。 */
@Component
final class PoolAcquisitions implements SmartInitializingSingleton {
    record Sample(Long acquisitions, Long nanos, Long maxNanos, Long timeouts) {}
    private static final Sample UNAVAILABLE = new Sample(null, null, null, null);
    private final DataSource source;
    private volatile Tracker tracker;

    PoolAcquisitions(DataSource source) { this.source = source; }

    @Override
    public void afterSingletonsInstantiated() {
        if (!(source instanceof HikariDataSource pool)) return;
        try {
            // 等已有监控完成装配，并与 Hikari 首次借连接时的延迟建池互斥。
            synchronized (pool) {
                if (pool.isClosed() || pool.getMetricsTrackerFactory() != null || pool.getMetricRegistry() != null)
                    return;
                pool.setMetricsTrackerFactory((name, stats) -> {
                    var created = new Tracker();
                    tracker = created;
                    return created;
                });
            }
        } catch (RuntimeException unavailable) {
            // 监控不可用不应阻断应用启动。
            tracker = null;
        }
    }

    Sample snapshot() {
        var current = tracker;
        if (current == null || current.closed) return UNAVAILABLE;
        long timeouts = current.timeouts.sum();
        long count = current.acquisitions.sum();
        long max = current.maxNanos.get();
        return new Sample(count, current.nanos.sum(), max, timeouts);
    }

    private static final class Tracker implements IMetricsTracker {
        final LongAdder acquisitions = new LongAdder();
        final LongAdder nanos = new LongAdder();
        final LongAccumulator maxNanos = new LongAccumulator(Long::max, 0);
        final LongAdder timeouts = new LongAdder();
        volatile boolean closed;

        @Override public void recordConnectionAcquiredNanos(long elapsed) {
            nanos.add(elapsed);
            maxNanos.accumulate(elapsed);
            acquisitions.increment();
        }

        // Hikari 对超时也先报告一次获取耗时，此处仅计超时次数。
        @Override public void recordConnectionTimeout() { timeouts.increment(); }

        @Override public void close() { closed = true; }
    }
}
