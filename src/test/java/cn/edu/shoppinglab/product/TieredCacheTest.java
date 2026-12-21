package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.math.BigDecimal;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.transaction.support.TransactionSynchronizationManager;

import static org.junit.jupiter.api.Assertions.*;

class TieredCacheTest {
    private final AtomicLong clock = new AtomicLong();
    private final Store store = new Store();
    private final List<Category> pens = List.of(new Category(1, "文具"));
    private final List<Category> books = List.of(new Category(2, "书"));

    private static final class Store implements CatalogStore {
        final Map<String, String> data = new ConcurrentHashMap<>();
        boolean offline, failWrite;
        Runnable onRead, onWrite;
        int reads, ttl;

        public String get(String key) {
            reads++;
            if (onRead != null) onRead.run();
            if (offline) throw new IllegalStateException();
            return data.get(key);
        }

        public void set(String key, String value, int ttlSeconds) {
            if (failWrite) throw new IllegalStateException();
            if (onWrite != null) onWrite.run();
            data.put(key, value);
            ttl = ttlSeconds;
        }

        public void close() {}
    }

    private CatalogCache create(String mode) {
        var env = new MockEnvironment().withProperty("shop.catalog.cache-mode", mode)
                .withProperty("shop.catalog.redis.ttl-seconds", "17");
        return new CatalogCache(env, () -> store, clock::get);
    }

    private static Product item(long shop, int stock) {
        return new Product(10 + shop, "笔", 1, "文具", new BigDecimal("4.50"), stock, shop, "店",
                1, false, "详情", "蓝色");
    }

    private static CatalogCache.PageKey key(long shop) {
        return new CatalogCache.PageKey(new ProductMapper.Filter("笔", null, false, shop), "stock", 1, 24);
    }

    private static ProductService.Page page(long shop, int stock) {
        return new ProductService.Page(List.of(item(shop, stock)), 1, 1, 24);
    }

    @Test
    void tieredHitsL1ThenUsesTypedRedisValuesForEachShopAndNegativeDetails() {
        CatalogCache cache = create("tiered");
        cache.categories(1L, () -> pens);
        cache.categories(2L, () -> books);
        cache.detail(11, () -> Optional.of(item(1, 2)));
        cache.detail(99, Optional::empty);
        cache.page(key(1), () -> page(1, 2));
        cache.page(key(2), () -> page(2, 8));
        assertSame(pens, cache.categories(1L, () -> fail("本地命中")));
        assertEquals(6, store.reads);
        assertEquals(6, store.data.size());
        assertEquals(17, store.ttl);
        clock.addAndGet(2_100_000_000L);
        assertEquals(books, cache.categories(2L, () -> fail("分类回源")));
        assertEquals(pens, cache.categories(1L, () -> fail("分类串店")));
        assertEquals(Optional.of(item(1, 2)), cache.detail(11, () -> fail("详情回源")));
        assertTrue(cache.detail(99, () -> fail("空值回源")).isEmpty());
        assertEquals(page(1, 2), cache.page(key(1), () -> fail("分页回源")));
        assertEquals(page(2, 8), cache.page(key(2), () -> fail("分页串店")));
        assertThrows(UnsupportedOperationException.class,
                () -> cache.page(key(2), () -> fail("分页重新加载")).items().clear());
        assertThrows(UnsupportedOperationException.class,
                () -> cache.categories(1L, () -> fail("分类重新加载")).clear());
        assertEquals(12, store.reads);
        assertTrue(store.data.keySet().stream().noneMatch(key -> key.contains("笔")));
    }

    @Test
    void redisOnlySkipsLocalRetentionAndRejectsStockChangesEvenAfterL1Eviction() {
        var cache = create("redis");
        cache.page(key(1), () -> page(1, 2));
        cache.page(key(2), () -> page(2, 8));
        cache.detail(11, () -> Optional.of(item(1, 2)));
        cache.categories(() -> pens);
        cache.invalidateStock(Set.of(11L));
        assertEquals(page(1, 3), cache.page(key(1), () -> page(1, 3)));
        assertEquals(3, cache.detail(11, () -> Optional.of(item(1, 3))).orElseThrow().stockQty());
        assertEquals(page(2, 8), cache.page(key(2), () -> fail("其他店无须失效")));
        assertEquals(pens, cache.categories(() -> fail("分类无须失效")));
        assertEquals(8, store.reads);
        cache.invalidate();
        assertEquals(books, cache.categories(() -> books));
        assertEquals(pens, create("redis").categories(() -> pens));
    }

    @Test
    void catalogChangesCannotCancelCooldownOrStartASecondProbe() {
        var cache = create("redis");
        store.offline = true;
        store.onRead = cache::invalidate;
        assertSame(pens, cache.categories(() -> pens));
        assertSame(books, cache.categories(() -> books));
        assertEquals(1, store.reads);
        clock.addAndGet(3_000_000_000L);
        store.offline = false;
        store.onRead = () -> {
            store.onRead = null;
            cache.invalidate();
            cache.categories(2L, () -> books);
        };
        cache.categories(() -> pens);
        assertEquals(2, store.reads);
        cache.categories(() -> pens);
        assertEquals(2, store.reads, "业务换代跳过写入应重新冷却");
        clock.addAndGet(3_000_000_000L);
        cache.categories(() -> pens);
        assertEquals(3, store.reads);
        assertEquals(1, cache.metrics().l2Errors());
    }

    @Test
    void readOnlyProbeKeepsOtherKeysOffRedisUntilWriteSucceeds() throws Exception {
        var cache = create("redis");
        store.failWrite = true;
        cache.categories(() -> pens);
        clock.addAndGet(3_000_000_000L);
        var loading = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var probe = pool.submit(() -> cache.categories(() -> {
                loading.countDown();
                try { assertTrue(release.await(5, TimeUnit.SECONDS)); }
                catch (InterruptedException e) { throw new AssertionError(e); }
                return pens;
            }));
            try {
                assertTrue(loading.await(5, TimeUnit.SECONDS));
                assertSame(books, cache.categories(2L, () -> books));
                assertEquals(2, store.reads, "探测回源时其他键应绕过 Redis");
            } finally {
                release.countDown();
            }
            assertSame(pens, probe.get());
        }
        store.failWrite = false;
        cache.categories(2L, () -> books);
        assertEquals(2, store.reads, "SET 失败应重新冷却");
        assertEquals(2, cache.metrics().l2Errors());
        clock.addAndGet(3_000_000_000L);
        cache.categories(() -> pens);
        cache.categories(2L, () -> books);
        assertEquals(4, store.reads);
        assertEquals(books, cache.categories(2L, () -> fail("成功写入后应恢复")));
    }

    @Test
    void failedDatabaseLoadReleasesProbeWithoutCountingARedisError() {
        var cache = create("redis");
        store.offline = true;
        cache.categories(() -> pens);
        store.offline = false;
        clock.addAndGet(3_000_000_000L);
        var failure = new IllegalArgumentException("数据库异常");
        assertSame(failure, assertThrows(IllegalArgumentException.class,
                () -> cache.categories(() -> { throw failure; })));
        cache.categories(2L, () -> books);
        assertEquals(2, store.reads);
        assertEquals(1, cache.metrics().l2Errors());
        clock.addAndGet(3_000_000_000L);
        cache.categories(() -> pens);
        assertEquals(pens, cache.categories(() -> fail("探测不能一直被占用")));
    }

    @Test
    void lateRedisWriteCannotDisplaceTheNewStockPage() {
        var cache = create("redis");
        store.onWrite = () -> {
            store.onWrite = null;
            cache.invalidateStock(Set.of(11L));
            assertEquals(page(1, 3), cache.page(key(1), () -> page(1, 3)));
        };
        assertEquals(page(1, 2), cache.page(key(1), () -> page(1, 2)));
        assertEquals(page(1, 3), cache.page(key(1), () -> fail("旧 SET 覆盖了新库存页")));
    }

    @Test
    void countersDistinguishMissesHitsEvictionsAndDatabaseLoads() {
        var env = new MockEnvironment().withProperty("shop.catalog.cache-mode", "tiered")
                .withProperty("shop.catalog.detail-limit", "1");
        var cache = new CatalogCache(env, () -> store, clock::get);
        cache.detail(11, () -> Optional.of(item(1, 3)));
        cache.detail(11, () -> fail("本地命中"));
        cache.detail(12, () -> Optional.of(item(2, 8)));
        cache.detail(11, () -> fail("二级命中"));
        assertEquals(new CatalogCache.Metrics("tiered", 256, 1, 1, 3, 2, 0, 1, 1, 2, 0, 2, 0), cache.metrics());
        cache.invalidate();
        assertEquals(0, cache.metrics().l1Entries());
        assertEquals(1, cache.metrics().invalidations());
        assertEquals(2, cache.metrics().dbLoads());
    }

    @Test
    void outageCoolsDownAndRecoveryCannotResurrectTheOldNamespace() {
        var cache = create("redis");
        cache.categories(() -> pens);
        store.offline = true;
        assertSame(books, cache.categories(() -> books));
        cache.categories(() -> books);
        assertEquals(2, store.reads);
        store.offline = false;
        clock.addAndGet(3_000_000_000L);
        assertEquals(books, cache.categories(() -> books));
        assertEquals(books, cache.categories(() -> fail("恢复后应命中新值")));
        assertEquals(4, store.reads);
    }

    @Test
    void databaseFailureEscapesOnceAndRedisWriteFailureDoesNotRepeatTheLoad() {
        var cache = create("redis");
        var loads = new AtomicLong();
        assertThrows(IllegalArgumentException.class, () -> cache.categories(() -> {
            loads.incrementAndGet();
            throw new IllegalArgumentException("数据库异常");
        }));
        store.failWrite = true;
        assertSame(pens, cache.categories(() -> { loads.incrementAndGet(); return pens; }));
        assertEquals(2, loads.get());
        assertEquals(2, store.reads);
    }

    @Test
    void transactionsNeverReadOrPopulateEitherTier() {
        var cache = create("tiered");
        cache.categories(() -> pens);
        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertSame(books, cache.categories(() -> books));
            cache.detail(11, Optional::empty);
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(false);
        }
        assertSame(pens, cache.categories(() -> fail("事务内值不应写入")));
        assertEquals(1, store.reads);
    }

    @Test
    void delayedReadCannotRepopulateRedisAfterInvalidation() throws Exception {
        var cache = create("tiered");
        var started = new CountDownLatch(1);
        var finish = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var old = pool.submit(() -> cache.page(key(1), () -> {
                started.countDown();
                try { assertTrue(finish.await(5, TimeUnit.SECONDS)); }
                catch (InterruptedException e) { throw new AssertionError(e); }
                return page(1, 2);
            }));
            try {
                assertTrue(started.await(5, TimeUnit.SECONDS));
                cache.invalidateStock(Set.of(11L));
                assertEquals(page(1, 3), cache.page(key(1), () -> page(1, 3)));
            } finally {
                finish.countDown();
            }
            assertEquals(page(1, 2), old.get());
            clock.addAndGet(2_100_000_000L);
            assertEquals(page(1, 3), cache.page(key(1), () -> fail("迟到结果覆盖了新值")));
        }
    }
}
