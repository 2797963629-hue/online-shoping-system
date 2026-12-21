package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import jakarta.annotation.PreDestroy;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.LongAdder;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;

import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** 仅用于单实例、所有商品变更都经本应用提交的公开读路径。不要存放交易、会话、图片。 */
@Component
public final class CatalogCache {
    record PageKey(ProductMapper.Filter filter, String sort, int page, int size) {}

    public record Metrics(String mode, int pageLimit, int detailLimit, long l1Hits, long l1Misses,
                          long l1Evictions, long l1Coalesced, int l1Entries, long l2Hits, long l2Misses,
                          long l2Errors, long dbLoads, long invalidations) {}

    private static final class Counters {
        final LongAdder hits = new LongAdder();
        final LongAdder misses = new LongAdder();
        final LongAdder evictions = new LongAdder();
        final LongAdder coalesced = new LongAdder();
    }

    private final Counters counters = new Counters();
    private final LongAdder dbLoads = new LongAdder();
    private final LongAdder invalidations = new LongAdder();
    private final CatalogL2 redis;
    private final String mode;
    private final int pageLimit;
    private final int detailLimit;
    private final LongSupplier clock;
    private volatile Snapshot current;

    @Autowired
    CatalogCache(Environment env) {
        this(env, () -> new JedisCatalogStore(
                env.getProperty("shop.catalog.redis.host", "127.0.0.1"),
                env.getProperty("shop.catalog.redis.port", Integer.class, 6379),
                env.getProperty("shop.catalog.redis.password", "")), System::nanoTime);
    }

    public CatalogCache(boolean enabled) {
        this(enabled ? "local" : "off", 256, 1024, System::nanoTime, null, 15);
    }

    CatalogCache(Environment env, Supplier<CatalogStore> storeFactory, LongSupplier clock) {
        this(configuredMode(env),
                env.getProperty("shop.catalog.page-limit", Integer.class, 256),
                env.getProperty("shop.catalog.detail-limit", Integer.class, 1024), clock, storeFactory,
                env.getProperty("shop.catalog.redis.ttl-seconds", Integer.class, 15));
    }

    private static String configuredMode(Environment env) {
        boolean legacy = env.getProperty("shop.catalog.cache-enabled", Boolean.class, false);
        String mode = env.getProperty("shop.catalog.cache-mode", legacy ? "local" : "off");
        if ("true".equalsIgnoreCase(env.getProperty("shop.cluster.enabled")) && (legacy || !"off".equals(mode))) {
            throw new IllegalArgumentException("集群须设置 shop.catalog.cache-enabled=false 和 shop.catalog.cache-mode=off");
        }
        return mode;
    }

    private CatalogCache(String mode, int pageLimit, int detailLimit, LongSupplier clock,
                         Supplier<CatalogStore> factory, int ttl) {
        if (!Set.of("off", "local", "redis", "tiered").contains(mode) || pageLimit < 1 || detailLimit < 1)
            throw new IllegalArgumentException("目录缓存模式或容量无效");
        this.mode = mode;
        this.pageLimit = pageLimit;
        this.detailLimit = detailLimit;
        this.clock = clock;
        redis = "redis".equals(mode) || "tiered".equals(mode) ? new CatalogL2(factory, ttl, clock) : null;
        current = new Snapshot();
    }

    @PreDestroy
    void close() {
        if (redis != null) redis.close();
    }

    public Metrics metrics() {
        var s = current;
        return new Metrics(mode, pageLimit, detailLimit, counters.hits.sum(), counters.misses.sum(),
                counters.evictions.sum(), counters.coalesced.sum(),
                s.pages.live() + s.details.live() + s.categories.live(),
                redis == null ? 0 : redis.hits.sum(), redis == null ? 0 : redis.misses.sum(),
                redis == null ? 0 : redis.errors.sum(), dbLoads.sum(), invalidations.sum());
    }

    private final class Snapshot {
        final boolean retain = !"redis".equals(mode);
        final Bucket<PageKey, ProductService.Page> pages = new Bucket<>(pageLimit, clock, counters, retain);
        final Bucket<Long, Optional<Product>> details = new Bucket<>(detailLimit, clock, counters, retain);
        final Bucket<Long, List<Category>> categories = new Bucket<>(pageLimit, clock, counters, retain);
    }

    // 提交时先换代，再通知浏览器。仍在执行的旧查询只持有旧代，无法填回新代。
    public synchronized void invalidate() {
        if ("off".equals(mode)) return;
        if (redis != null) redis.invalidate();
        current = new Snapshot();
        invalidations.increment();
    }

    // 库存始终为正时，筛选、排序、总数和分类均不变，仅命中该商品的页面和详情需要重读。
    public synchronized void invalidateStock(Set<Long> productIds) {
        if ("off".equals(mode) || productIds.isEmpty()) return;
        if (redis != null) redis.invalidateStock(productIds);
        invalidations.increment();
        var snapshot = current;
        snapshot.details.removeKeys(productIds);
        snapshot.pages.removeMatchingOrLoading(page -> {
            for (var item : page.items()) if (productIds.contains(item.productId())) return true;
            return false;
        });
    }

    private boolean bypass() {
        return "off".equals(mode) || TransactionSynchronizationManager.isActualTransactionActive();
    }

    boolean retainsPages() { return "local".equals(mode) || "tiered".equals(mode); }

    static boolean bypassPage(String keyword, int size) {
        return size > 24 || (keyword != null && keyword.length() > 120)
                || TransactionSynchronizationManager.isActualTransactionActive();
    }

    private <V> V database(Supplier<V> loader) {
        dbLoads.increment();
        return loader.get();
    }

    ProductService.Page page(PageKey key, Supplier<ProductService.Page> loader) {
        if ("off".equals(mode) || bypassPage(key.filter().keyword(), key.size()))
            return database(loader);
        return current.pages.read(key, () -> redis == null ? database(loader)
                : redis.page(key, () -> database(loader)));
    }

    Optional<Product> detail(long id, Supplier<Optional<Product>> loader) {
        if (bypass()) return database(loader);
        return current.details.read(id, () -> redis == null ? database(loader)
                : redis.detail(id, () -> database(loader)));
    }

    List<Category> categories(Supplier<List<Category>> loader) {
        return categories(null, loader);
    }

    List<Category> categories(Long shopId, Supplier<List<Category>> loader) {
        if (bypass()) return database(loader);
        long key = shopId == null ? 0 : shopId;
        return current.categories.read(key, () -> redis == null ? database(loader)
                : redis.categories(key, () -> database(loader)));
    }

    static final class Bucket<K, V> {
        private final int limit;
        private final LongSupplier clock;
        private final Counters counters;
        private final boolean retain;
        private final LinkedHashMap<K, Entry<V>> entries = new LinkedHashMap<>(16, .75f, true);

        private static final class Entry<V> {
            final CompletableFuture<V> result = new CompletableFuture<>();
            volatile long expires;
        }

        Bucket(int limit) { this(limit, System::nanoTime); }

        Bucket(int limit, LongSupplier clock) {
            this(limit, clock, new Counters(), true);
        }

        Bucket(int limit, LongSupplier clock, Counters counters, boolean retain) {
            this.limit = limit;
            this.clock = clock;
            this.counters = counters;
            this.retain = retain;
        }

        int live() {
            if (!retain) return 0;
            synchronized (entries) {
                long now = clock.getAsLong();
                int count = 0;
                for (var e : entries.values()) if (e.result.isDone() && now - e.expires < 0) count++;
                return count;
            }
        }

        void removeKeys(Set<K> keys) {
            synchronized (entries) {
                for (var key : keys) entries.remove(key);
            }
        }

        void removeMatchingOrLoading(Predicate<V> changed) {
            synchronized (entries) {
                // 未完成的旧查询还不能判断包含哪些商品，直接摘除，提交线程不等待数据库。
                entries.values().removeIf(entry -> {
                    var value = entry.result.getNow(null);
                    return value == null || changed.test(value);
                });
            }
        }

        // 锁只保护小型 LRU。首个请求在锁外查询数据库，同键等待者不占连接池。
        V read(K key, Supplier<V> loader) {
            Entry<V> entry;
            boolean owner;
            synchronized (entries) {
                entry = entries.get(key);
                owner = entry == null || (entry.result.isDone() && clock.getAsLong() - entry.expires >= 0);
                if (owner) {
                    if (retain) counters.misses.increment();
                    entry = new Entry<>();
                    entries.put(key, entry);
                    if (entries.size() > limit) {
                        entries.pollFirstEntry();
                        if (retain) counters.evictions.increment();
                    }
                } else if (!entry.result.isDone()) counters.coalesced.increment();
                else counters.hits.increment();
            }
            if (!owner) {
                try {
                    return entry.result.join();
                } catch (CompletionException failure) {
                    if (failure.getCause() instanceof RuntimeException cause) throw cause;
                    throw failure;
                }
            }
            try {
                V value = loader.get();
                // 纯 Redis 模式仅共享在途请求，完成后不在 JVM 保留结果。
                if (!retain) synchronized (entries) { entries.remove(key, entry); }
                entry.expires = clock.getAsLong()
                        + ThreadLocalRandom.current().nextLong(1_500_000_000L, 2_000_000_001L);
                entry.result.complete(value);
                return value;
            } catch (RuntimeException | Error failure) {
                synchronized (entries) { entries.remove(key, entry); }
                entry.result.completeExceptionally(failure);
                throw failure;
            }
        }
    }
}
