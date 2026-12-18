package cn.edu.shoppinglab.operations;

import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import org.springframework.stereotype.Component;

@Component
final class OperationsWindow {
    record Counts(long requests, long errors, long slowRequests, long slowSql) {}

    private static final int WINDOW_MS = 60_000;
    private final LongSupplier clock;
    private final long[] stamp = new long[WINDOW_MS];
    private final int[] requests = new int[WINDOW_MS];
    private final int[] errors = new int[WINDOW_MS];
    private final int[] slowRequests = new int[WINDOW_MS];
    private final int[] slowSql = new int[WINDOW_MS];

    OperationsWindow() { this(System::nanoTime); }

    OperationsWindow(LongSupplier clock) { this.clock = clock; }

    long now() { return clock.getAsLong(); }

    // 单调时钟按完成时刻分桶。每毫秒一个固定槽位，不保留单条请求或 SQL。
    private int slot(long now) {
        long ms = TimeUnit.NANOSECONDS.toMillis(now);
        int index = Math.floorMod(ms, WINDOW_MS);
        if (stamp[index] != ms) {
            stamp[index] = ms;
            requests[index] = errors[index] = slowRequests[index] = slowSql[index] = 0;
        }
        return index;
    }

    synchronized void request(long started, int status) {
        long end = now();
        int i = slot(end);
        requests[i]++;
        if (status >= 500 && status < 600) errors[i]++;
        if (end - started >= TimeUnit.MILLISECONDS.toNanos(300)) slowRequests[i]++;
    }

    synchronized void slowStatement() {
        slowSql[slot(now())]++;
    }

    synchronized Counts snapshot() {
        long cutoff = TimeUnit.NANOSECONDS.toMillis(now()) - WINDOW_MS;
        long total = 0, failed = 0, slow = 0, sql = 0;
        for (int i = 0; i < WINDOW_MS; i++) {
            if (stamp[i] <= cutoff) continue;
            total += requests[i];
            failed += errors[i];
            slow += slowRequests[i];
            sql += slowSql[i];
        }
        return new Counts(total, failed, slow, sql);
    }
}
