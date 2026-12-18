package cn.edu.shoppinglab.operations;

import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class OperationsWindowTest {
    private final AtomicLong tick = new AtomicLong();
    private final OperationsWindow window = new OperationsWindow(tick::get);

    @Test
    void expiresByCompletionTimeAndReusesSlotsWithoutCarryingOldCounts() {
        tick.set(925_000_000L);
        window.request(tick.get() - 300_000_000L, 503);
        tick.addAndGet(1_000_000L);
        window.request(tick.get() - 299_999_999L, 499);
        tick.set(60_924_000_000L);
        assertEquals(new OperationsWindow.Counts(2, 1, 1, 0), window.snapshot());
        tick.addAndGet(1_000_000L);
        assertEquals(new OperationsWindow.Counts(1, 0, 0, 0), window.snapshot());
        window.request(tick.get(), 200);
        assertEquals(new OperationsWindow.Counts(2, 0, 0, 0), window.snapshot());
        tick.addAndGet(120_000_000_000L);
        assertEquals(new OperationsWindow.Counts(0, 0, 0, 0), window.snapshot());
    }

    @Test
    void concurrentCompletionsDoNotLoseCounts() {
        tick.set(500_000_000L);
        IntStream.range(0, 10_000).parallel().forEach(i -> window.request(0, i % 2 == 0 ? 200 : 500));
        assertEquals(new OperationsWindow.Counts(10_000, 5_000, 10_000, 0), window.snapshot());
    }
}
