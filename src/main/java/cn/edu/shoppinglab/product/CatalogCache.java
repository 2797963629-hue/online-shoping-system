package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.LongSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronizationManager;

/** 仅用于单实例、所有商品变更都经本应用提交的公开读路径。不要存放交易、会话、图片。 */
@Component
public final class CatalogCache {
    record PageKey(ProductMapper.Filter filter, String sort, int page, int size) {}

    private final boolean enabled;
    private volatile Snapshot current = new Snapshot();

    public CatalogCache(@Value("${shop.catalog.cache-enabled:false}") boolean enabled) {
        this.enabled = enabled;
    }

    private static final class Snapshot {
        final Bucket<PageKey, ProductService.Page> pages = new Bucket<>(256);
        final Bucket<Long, Optional<Product>> details = new Bucket<>(1024);
        final Bucket<Boolean, List<Category>> categories = new Bucket<>(1);
    }

    // 提交时先换代，再通知浏览器。仍在执行的旧查询只持有旧代，无法填回新代。
    public void invalidate() {
        if (enabled) current = new Snapshot();
    }

    // 库存始终为正时，筛选、排序、总数和分类均不变，仅命中该商品的页面和详情需要重读。
    public void invalidateStock(Set<Long> productIds) {
        if (!enabled || productIds.isEmpty()) return;
        var snapshot = current;
        snapshot.details.removeKeys(productIds);
        snapshot.pages.removeMatchingOrLoading(page -> {
            for (var item : page.items()) if (productIds.contains(item.productId())) return true;
            return false;
        });
    }

    private boolean bypass() {
        return !enabled || TransactionSynchronizationManager.isActualTransactionActive();
    }

    ProductService.Page page(PageKey key, Supplier<ProductService.Page> loader) {
        String keyword = key.filter().keyword();
        if (bypass() || key.size() > 24 || (keyword != null && keyword.length() > 120))
            return loader.get();
        return current.pages.read(key, loader);
    }

    Optional<Product> detail(long id, Supplier<Optional<Product>> loader) {
        return bypass() ? loader.get() : current.details.read(id, loader);
    }

    List<Category> categories(Supplier<List<Category>> loader) {
        return bypass() ? loader.get() : current.categories.read(true, loader);
    }

    static final class Bucket<K, V> {
        private final int limit;
        private final LongSupplier clock;
        private final LinkedHashMap<K, Entry<V>> entries = new LinkedHashMap<>(16, .75f, true);

        private static final class Entry<V> {
            final CompletableFuture<V> result = new CompletableFuture<>();
            volatile long expires;
        }

        Bucket(int limit) { this(limit, System::nanoTime); }

        Bucket(int limit, LongSupplier clock) {
            this.limit = limit;
            this.clock = clock;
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
                    entry = new Entry<>();
                    entries.put(key, entry);
                    if (entries.size() > limit) entries.pollFirstEntry();
                }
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
