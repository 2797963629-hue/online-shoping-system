package cn.edu.shoppinglab.operations;

import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.events.EventStreams;
import com.zaxxer.hikari.HikariDataSource;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.lang.management.ManagementFactory;
import javax.sql.DataSource;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OperationsController {
    static final String PATH = "/api/admin/operations";
    private final SessionAccess access;
    private final OperationsMapper operations;
    private final OperationsWindow window;
    private final EventStreams streams;
    private final DataSource source;
    private final PoolAcquisitions acquisitions;

    OperationsController(SessionAccess access, OperationsMapper operations, OperationsWindow window,
                         EventStreams streams, DataSource source, PoolAcquisitions acquisitions) {
        this.access = access;
        this.operations = operations;
        this.window = window;
        this.streams = streams;
        this.source = source;
        this.acquisitions = acquisitions;
    }

    public record Snapshot(long sampledAt, long uptimeSeconds, long heapUsedBytes, long heapMaxBytes,
                           Integer poolActive, Integer poolMax, Integer poolPending, int activeStreams,
                           long requests60s, long errors60s, long slowRequests60s, long slowSql60s,
                           long overdueGroups, long oldestOverdueSeconds,
                           Long poolAcquisitions, Long poolAcquireNanos, Long poolAcquireMaxNanos, Long poolTimeouts) {}

    private record Pool(Integer active, Integer max, Integer pending) {
        static final Pool UNAVAILABLE = new Pool(null, null, null);

        static Pool read(DataSource source) {
            if (!(source instanceof HikariDataSource hikari)) return UNAVAILABLE;
            try {
                var pool = hikari.getHikariPoolMXBean();
                if (pool == null) return UNAVAILABLE;
                return new Pool(pool.getActiveConnections(), hikari.getMaximumPoolSize(),
                        pool.getThreadsAwaitingConnection());
            } catch (RuntimeException unavailable) {
                // 仅连接池读数可降级，不能把获取失败误报为没有连接等待。
                return UNAVAILABLE;
            }
        }
    }

    @GetMapping(PATH)
    public Snapshot snapshot(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        access.requireRole(request, "admin");
        var backlog = operations.backlog();
        var counts = window.snapshot();
        var heap = ManagementFactory.getMemoryMXBean().getHeapMemoryUsage();
        var pool = Pool.read(source);
        var timings = acquisitions.snapshot();
        return new Snapshot(System.currentTimeMillis(), ManagementFactory.getRuntimeMXBean().getUptime() / 1000,
                heap.getUsed(), heap.getMax(), pool.active(), pool.max(), pool.pending(), streams.activeStreams(),
                counts.requests(), counts.errors(), counts.slowRequests(), counts.slowSql(),
                backlog.overdueGroups(), backlog.oldestOverdueSeconds(),
                timings.acquisitions(), timings.nanos(), timings.maxNanos(), timings.timeouts());
    }
}
