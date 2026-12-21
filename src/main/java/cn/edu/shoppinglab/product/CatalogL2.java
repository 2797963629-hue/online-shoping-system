package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.LongAdder;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

/** 单应用的 Redis 读路径。提交线程只更新进程内版本，绝不等待网络。 */
final class CatalogL2 {
    private record Payload<V>(String key, long revision, V value) {}
    private record Ticket(long generation, long revision, long circuit, boolean probe, int lane, long writeVersion) {}
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final TypeReference<Payload<ProductService.Page>> PAGE = new TypeReference<>() {};
    private static final TypeReference<Payload<Optional<Product>>> DETAIL = new TypeReference<>() {};
    private static final TypeReference<Payload<List<Category>>> CATEGORIES = new TypeReference<>() {};
    private static final int MAX_CHARS = 256 * 1024;

    private final CatalogStore store;
    private final String namespace = "gogo:catalog:" + UUID.randomUUID() + ":";
    private final int ttl;
    private final LongSupplier clock;
    final LongAdder hits = new LongAdder();
    final LongAdder misses = new LongAdder();
    final LongAdder errors = new LongAdder();

    // 固定槽碰撞只会让无关商品多回源一次，不会漏掉变更。版本不依赖 L1 是否仍保留该页。
    private final long[] stock = new long[8192];
    // 网络中尚未完成的 SET 不能撤销。库存提交后只给有在途写入的槽换键。
    private final int[] writers = new int[1024];
    private final long[] writeVersions = new long[writers.length];
    private long generation, revision, circuit, retryAt;
    private boolean cooling, probing;

    CatalogL2(Supplier<CatalogStore> factory, int ttl, LongSupplier clock) {
        if (ttl <= 0) throw new IllegalArgumentException("Redis 缓存时效必须是正秒数");
        this.ttl = ttl;
        this.clock = clock;
        this.store = factory.get();
    }

    void close() { store.close(); }

    synchronized void invalidate() {
        generation++;
    }

    synchronized void invalidateStock(Set<Long> ids) {
        revision++;
        for (long id : ids) stock[slot(id)] = revision;
        for (int i = 0; i < writers.length; i++) {
            if (writers[i] > 0) writeVersions[i] = revision;
        }
    }

    private int slot(long id) { return Math.floorMod(id, stock.length); }

    private synchronized Ticket begin(String suffix) {
        if (cooling) {
            if (probing || clock.getAsLong() - retryAt < 0) return null;
            probing = true;
        }
        int lane = Math.floorMod(suffix.hashCode(), writers.length);
        return new Ticket(generation, revision, circuit, probing, lane, writeVersions[lane]);
    }

    private synchronized void finishProbe(Ticket ticket, boolean verified) {
        if (!ticket.probe || ticket.circuit != circuit) return;
        if (verified) cooling = probing = false;
        else coolDown();
    }

    private synchronized void failed(Ticket ticket) {
        errors.increment();
        // 上下架等业务换代不能取消冷却或并发打开多个探测。
        if (ticket.circuit != circuit) return;
        circuit++;
        // 即使断线期间旧 Redis 数据仍在，恢复后也只能读取新代。
        invalidate();
        coolDown();
    }

    private void coolDown() {
        cooling = true;
        probing = false;
        retryAt = clock.getAsLong() + TimeUnit.SECONDS.toNanos(2);
    }

    private synchronized boolean fresh(Ticket ticket, long version, Object value) {
        if (ticket.generation != generation || version < 0 || version > revision) return false;
        if (value instanceof ProductService.Page page) {
            for (var item : page.items()) if (stock[slot(item.productId())] > version) return false;
        } else if (value instanceof Optional<?> detail && detail.orElse(null) instanceof Product item) {
            return stock[slot(item.productId())] <= version;
        }
        return true;
    }

    private synchronized boolean startWrite(Ticket ticket, Object value) {
        if (ticket.writeVersion != writeVersions[ticket.lane] || !fresh(ticket, ticket.revision, value)) return false;
        writers[ticket.lane]++;
        return true;
    }

    private synchronized void endWrite(Ticket ticket) {
        writers[ticket.lane]--;
    }

    ProductService.Page page(CatalogCache.PageKey key, Supplier<ProductService.Page> loader) {
        return read("p:" + digest(key), PAGE, loader);
    }

    Optional<Product> detail(long id, Supplier<Optional<Product>> loader) {
        return read("d:" + id, DETAIL, loader);
    }

    List<Category> categories(long shopId, Supplier<List<Category>> loader) {
        return List.copyOf(read("c:" + shopId, CATEGORIES, loader));
    }

    private static String digest(CatalogCache.PageKey key) {
        try {
            var digest = MessageDigest.getInstance("SHA-256");
            return HexFormat.of().formatHex(digest.digest(JSON.writeValueAsBytes(key)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private <V> V read(String suffix, TypeReference<Payload<V>> type, Supplier<V> loader) {
        var ticket = begin(suffix);
        if (ticket == null) return loader.get();
        String key = namespace + ticket.generation + ":" + ticket.writeVersion + ":" + suffix;
        try {
            String raw = store.get(key);
            if (raw != null) {
                if (raw.length() > MAX_CHARS) throw new IllegalArgumentException("缓存项过大");
                var entry = JSON.readValue(raw, type);
                if (entry.value == null || !key.equals(entry.key)) throw new IllegalArgumentException("缓存项不匹配");
                if (fresh(ticket, entry.revision, entry.value)) {
                    if (ticket.probe) finishProbe(ticket, true);
                    hits.increment();
                    return entry.value;
                }
            }
            misses.increment();
        } catch (RuntimeException unavailable) {
            failed(ticket);
            return loader.get();
        }

        // 只读 Redis 也能返回未命中。探测须等 SET 成功，回源失败或跳过写入则重新冷却。
        boolean written = false;
        try {
            V value = loader.get();
            if (!startWrite(ticket, value)) return value;
            try {
                String raw = JSON.writeValueAsString(new Payload<>(key, ticket.revision, value));
                if (raw.length() <= MAX_CHARS) {
                    store.set(key, raw, ttl);
                    written = true;
                }
            } catch (RuntimeException unavailable) {
                failed(ticket);
            } finally {
                endWrite(ticket);
            }
            return value;
        } finally {
            if (ticket.probe) finishProbe(ticket, written);
        }
    }
}
