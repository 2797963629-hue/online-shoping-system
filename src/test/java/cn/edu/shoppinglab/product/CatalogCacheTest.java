package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.math.BigDecimal;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import org.junit.jupiter.api.Test;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import static org.junit.jupiter.api.Assertions.*;

class CatalogCacheTest {
    private final CatalogCache cache = new CatalogCache(true);

    @Test
    void waitsForOneLoaderButDoesNotBlockAnUnrelatedKey() throws Exception {
        var bucket = new CatalogCache.Bucket<Integer,Integer>(8);
        var loads = new AtomicInteger();
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var first = pool.submit(() -> bucket.read(1, () -> {
                entered.countDown();
                await(release);
                return loads.incrementAndGet();
            }));
            await(entered);
            var next = pool.submit(() -> bucket.read(1, loads::incrementAndGet));
            var unrelated = pool.submit(() -> bucket.read(2, () -> 42));
            try {
                assertEquals(42, unrelated.get(2,TimeUnit.SECONDS));
            } finally {
                release.countDown();
            }
            assertEquals(1,first.get());
            assertEquals(1,next.get());
            assertEquals(1,loads.get());
        }
    }

    @Test
    void oldReadCannotRepopulateAfterCommit() throws Exception {
        var start = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var before = List.of(new Category(1,"旧"));
        var after = List.of(new Category(2,"新"));
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var delayed = pool.submit(() -> cache.categories(() -> {
                start.countDown();
                await(release);
                return before;
            }));
            await(start);
            cache.invalidate();
            try {
                assertSame(after, cache.categories(() -> after));
            } finally {
                release.countDown();
            }
            assertSame(before, delayed.get());
            assertSame(after, cache.categories(() -> fail("旧代不能覆盖新代")));
        }
    }

    @Test
    void loadingPageCannotRefillAfterAStockChange() throws Exception {
        var key = new CatalogCache.PageKey(new ProductMapper.Filter(null, null, false), "stock", 1, 24);
        var before = pageWithStock(3);
        var after = pageWithStock(2);
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var delayed = pool.submit(() -> cache.page(key, () -> {
                started.countDown();
                await(release);
                return before;
            }));
            await(started);
            try {
                cache.invalidateStock(Set.of(11L));
                var fresh = pool.submit(() -> cache.page(key, () -> after));
                assertSame(after, fresh.get(2, TimeUnit.SECONDS));
            } finally {
                release.countDown();
            }
            assertSame(before, delayed.get());
            assertSame(after, cache.page(key, () -> fail("提交前的加载不能污染新页")));
        }
    }

    private static ProductService.Page pageWithStock(int qty) {
        var product = new Product(11, "笔", 1, "文具", BigDecimal.ONE, qty, 3, "店", 1, false);
        return new ProductService.Page(List.of(product), 1, 1, 24);
    }

    @Test
    void failuresDoNotPoisonAnEntryAndTheLeastUsedEntryIsEvicted() {
        var bucket = new CatalogCache.Bucket<Integer,Integer>(2);
        assertThrows(IllegalArgumentException.class, () ->
                bucket.read(1, () -> { throw new IllegalArgumentException(); }));
        assertEquals(11, bucket.read(1, () -> 11));
        bucket.read(2, () -> 22);
        assertEquals(11, bucket.read(1, () -> 111));
        bucket.read(3, () -> 33);
        assertEquals(222, bucket.read(2, () -> 222));
    }

    @Test
    void ttlIsBoundedAndHitsDoNotExtendIt() {
        var time = new AtomicLong();
        var bucket = new CatalogCache.Bucket<Integer,Integer>(1, time::get);
        assertEquals(1,bucket.read(1, () -> 1));
        time.set(1_499_999_999L);
        assertEquals(1,bucket.read(1, () -> 2));
        time.set(2_000_000_001L);
        assertEquals(3,bucket.read(1, () -> 3));
    }

    @Test
    void negativeResultsAreInvalidatedToo() {
        var count = new AtomicInteger();
        for (int i=0; i<2; i++) cache.detail(12, () -> {
            count.incrementAndGet();
            return Optional.empty();
        });
        assertEquals(1,count.get());
        cache.invalidate();
        cache.detail(12, () -> {count.incrementAndGet(); return Optional.empty();});
        assertEquals(2,count.get());
    }

    @Test
    void defaultDisabledAndTransactionalReadsBypassCachedData() {
        var off = new CatalogCache(false);
        var old = List.of(new Category(1,"旧"));
        off.categories(() -> old);
        assertTrue(off.categories(List::of).isEmpty());
        cache.categories(() -> old);
        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertTrue(cache.categories(List::of).isEmpty());
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(false);
        }
        assertSame(old, cache.categories(List::of));
    }

    private static void await(CountDownLatch latch) {
        try { assertTrue(latch.await(5, TimeUnit.SECONDS)); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); fail(e); }
    }
}
