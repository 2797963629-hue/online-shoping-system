package cn.edu.shoppinglab.inventory;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.order.dto.CheckoutLine;
import cn.edu.shoppinglab.shop.ShopMapper;
import java.util.List;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class InventoryService {
    private final ChangeEvents changes;
    private final InventoryMapper ledger;

    public InventoryService(InventoryMapper ledger, ChangeEvents changes) {
        this.changes = changes;
        this.ledger = ledger;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public void adjust(ShopMapper.Store store, long id, int delta, String key, String reason) {
        long shop = store.shopId();
        int before = lock(shop, id);
        // 同一商品上的重试等待前一次事务完成，再核对原始请求。
        var prior = ledger.previous(shop, key);
        if (prior != null) {
            if (prior.equals(new InventoryMapper.Adjustment(id, delta, reason))) return;
            throw reused();
        }
        try {
            record(shop, id, store.ownerId(), "MANUAL", before, delta, reason, null, key);
        } catch (DuplicateKeyException conflict) {
            // 不同商品并发使用同一个请求号，唯一键冲突后回滚本次改动。
            throw reused();
        }
    }

    private BusinessException reused() {
        return new BusinessException(HttpStatus.CONFLICT, "此请求号已用于另一笔库存调整。");
    }

    // 只在结算事务已逐件加锁并验证库存后调用，不重复读取。更新仍核对店铺和锁定时库存。
    @Transactional(propagation=Propagation.MANDATORY)
    public void reserve(long actor, List<CheckoutLine> lines) {
        for (var line : lines) {
            if (line.quantity() < 1 || line.quantity() > line.beforeQty() || ledger.reserve(line) != 1)
                throw new BusinessException(HttpStatus.CONFLICT, "商品库存已变化，请重新确认。");
        }
        if (ledger.appendReservations(actor, lines) != lines.size())
            throw new IllegalStateException("预占流水写入不完整");
        for (var line : lines)
            changes.stock(line.shopId(), line.productId(), line.beforeQty(), line.beforeQty() - line.quantity());
    }

    @Transactional
    public void refund(long shop, long id, long actor, long orderId, int quantity) {
        record(shop, id, actor, "REFUND", lock(shop, id), quantity, "退款通过", orderId, null);
    }

    @Transactional
    public void release(long shop, long id, Long actor, long orderId, int quantity) {
        record(shop, id, actor, "RELEASE", lock(shop, id), quantity,
               actor == null ? "超时释放" : "取消释放", orderId, null);
    }

    private int lock(long shop, long id) {
        Integer qty = ledger.lock(shop, id);
        if (qty == null) throw new BusinessException(HttpStatus.NOT_FOUND, "商品不存在。");
        return qty;
    }

    private void record(long shop, long id, Long actor, String type, int before, int delta,
                        String reason, Long orderId, String key) {
        long after = (long) before + delta;
        // 补货和退款要为仍可能取消的预占库存留出空间。
        long held = delta > 0 && !type.equals("RELEASE") ? ledger.reserved(id) : 0;
        if (after < 0 || after + held > Integer.MAX_VALUE)
            throw new BusinessException(HttpStatus.CONFLICT, "调整后的库存超出允许范围。");
        if (ledger.update(shop, id, (int) after) != 1)
            throw new BusinessException(HttpStatus.CONFLICT, "库存更新失败。");
        ledger.append(shop, id, actor, type, before, delta, (int) after, reason, orderId, key);
        changes.stock(shop, id, before, (int) after);
    }
}
