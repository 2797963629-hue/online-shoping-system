package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.product.CatalogCache;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import static cn.edu.shoppinglab.events.Audience.*;

@Component
public class ChangeEvents {
    private final ChangeMapper mapper;
    private final EventStreams streams;
    private final CatalogCache catalog;

    public ChangeEvents(ChangeMapper mapper, EventStreams streams, CatalogCache catalog) {
        this.catalog = catalog;
        this.mapper = mapper;
        this.streams = streams;
    }

    // 一次提交对每个接收方最多发送一条消息。回滚时 Spring 不调用 afterCommit。
    private final class Batch implements TransactionSynchronization {
        final Map<Audience, Set<String>> changes = new LinkedHashMap<>();
        final Set<Long> quantityChanges = new LinkedHashSet<>();
        Set<Long> publicIds = Set.of();
        long checkedAt;
        boolean invalidateAll;

        void add(Audience recipient, String topic) {
            changes.computeIfAbsent(recipient, ignored -> new LinkedHashSet<>()).add(topic);
        }

        @Override
        public void beforeCommit(boolean readOnly) {
            if (quantityChanges.isEmpty() || changes.containsKey(CATALOG)) return;
            checkedAt = streams.catalogVersion();
            var visible = mapper.visibleStock(quantityChanges);
            if (visible.isEmpty()) return;
            add(CATALOG, "catalog");
            // 缓存失效集合可能包含隐藏商品，只有整批均可见才允许缩小回查范围。
            if (!invalidateAll && visible.equals(quantityChanges)) publicIds = visible;
        }

        @Override
        public void afterCommit() {
            // 事务内判断是否应广播可能读到旧的店铺可见性，失效不依赖该判断。
            if (invalidateAll) catalog.invalidate();
            else if (!quantityChanges.isEmpty()) catalog.invalidateStock(quantityChanges);
            streams.publish(changes, publicIds, checkedAt);
        }
    }

    private void record(Consumer<Batch> action) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) {
            // 单语句自动提交的购物车、地址等操作，调用方已确认写入成功。
            var batch = new Batch();
            action.accept(batch);
            batch.beforeCommit(false);
            batch.afterCommit();
            return;
        }
        for (var sync : TransactionSynchronizationManager.getSynchronizations()) {
            if (sync instanceof Batch batch) {
                action.accept(batch);
                return;
            }
        }
        var batch = new Batch();
        TransactionSynchronizationManager.registerSynchronization(batch);
        action.accept(batch);
    }

    public void cart(long user) { record(b -> b.add(customer(user), "cart")); }
    public void profile(long user) { record(b -> b.add(customer(user), "profile")); }
    public void settings(long shop) { record(b -> b.add(merchant(shop), "shop")); }
    public void platform() { record(b -> b.add(ADMIN, "platform")); }

    public void messages(long user, Long shop) {
        record(b -> {
            b.add(customer(user), "messages");
            b.add(shop == null ? ADMIN : merchant(shop), "messages");
        });
    }

    public void readMessages(long user, Long shop, boolean customerSide) {
        Audience recipient = customerSide ? customer(user) : (shop == null ? ADMIN : merchant(shop));
        record(b -> b.add(recipient, "messages"));
    }

    public void application(long user) {
        profile(user);
        platform();
    }

    public void shopState(long shop) {
        long owner = mapper.owner(shop);
        record(b -> {
            b.invalidateAll = true;
            b.add(customer(owner), "profile");
            b.add(merchant(shop), "shop");
            b.add(merchant(shop), "products");
            b.add(ADMIN, "platform");
            b.add(ADMIN, "products");
            if (mapper.listed(shop)) b.add(CATALOG, "catalog");
        });
    }

    public void draft(long shop) {
        record(b -> {
            b.add(merchant(shop), "products");
            b.add(ADMIN, "products");
            b.add(ADMIN, "platform");
        });
    }

    public enum ProductChange { EDITED, VISIBILITY, MODERATION, STOCK }

    public void stock(long shop, long id, int before, int after) {
        product(shop, id, ProductChange.STOCK, before > 0 && after > 0 && before != after);
    }

    public void product(long shop, long id, ProductChange change) {
        product(shop, id, change, false);
    }

    private void product(long shop, long id, ProductChange change, boolean quantityOnly) {
        record(b -> {
            if (quantityOnly) b.quantityChanges.add(id);
            else b.invalidateAll = true;
            b.add(merchant(shop), "products");
            b.add(ADMIN, "products");
            if (change == ProductChange.VISIBILITY || change == ProductChange.MODERATION)
                b.add(ADMIN, "platform");
            if (!quantityOnly && !b.changes.containsKey(CATALOG)
                    && mapper.publicProduct(id, change == ProductChange.VISIBILITY, change == ProductChange.MODERATION))
                b.add(CATALOG, "catalog");
        });
    }

    public void purchase(long user, long shop) {
        record(b -> {
            b.add(customer(user), "orders");
            b.add(merchant(shop), "orders");
        });
    }

    public void order(long order, boolean statisticsOrDispute) {
        var parties = mapper.parties(order);
        purchase(parties.userId(), parties.shopId());
        if (statisticsOrDispute) record(b -> b.add(ADMIN, "orders"));
    }
}
