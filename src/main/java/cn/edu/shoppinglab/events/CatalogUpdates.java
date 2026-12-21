package cn.edu.shoppinglab.events;

import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Set;

/** 每个商品仅保留最后变更的版本。分组独立追赶，超出记录范围的组仍收到全量通知。 */
final class CatalogUpdates {
    static final int LIMIT = 64;
    private static final long MAX_SAFE_ID = 9_007_199_254_740_991L;
    private final LinkedHashMap<Long, Long> latest = new LinkedHashMap<>();
    private volatile long version;
    private volatile long lastFull;
    private long discarded;

    long version() { return version; }

    boolean superseded(long checkedAt) { return checkedAt < lastFull; }

    synchronized void record(Set<Long> ids, long checkedAt) {
        long next = version + 1;
        if (ids == null || ids.isEmpty() || ids.size() > LIMIT || checkedAt < 0 || checkedAt > version
                || ids.stream().anyMatch(id -> id == null || id <= 0 || id > MAX_SAFE_ID)) {
            latest.clear();
            lastFull = next;
        } else if (superseded(checkedAt)) {
            // 迟到的库存通知必须全量补查，但它不改变可见性，不能让后续已核实的通知连锁降级。
            latest.clear();
            discarded = next;
        } else {
            for (Long id : ids) {
                latest.putLast(id, next);
                if (latest.size() > LIMIT) discarded = latest.pollFirstEntry().getValue();
            }
        }
        version = next;
    }

    /** 空集合表示需要完整回查，绝不截断编号后冒充精确并集。 */
    synchronized Set<Long> since(long from, long through) {
        if (from < lastFull || from < discarded || through != version) return Set.of();
        var ids = new LinkedHashSet<Long>();
        for (var entry : latest.entrySet()) {
            if (entry.getValue() > from) ids.add(entry.getKey());
        }
        return Set.copyOf(ids);
    }
}
