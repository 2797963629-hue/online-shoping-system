package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.inventory.InventoryService;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import cn.edu.shoppinglab.order.service.OrderStatusService;
import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(propagation=Propagation.MANDATORY)
public class AfterSaleService {
    private final ChangeEvents changes;
    private final OrderStatusMapper flow;
    private final ReturnMapper returns;
    private final OrderStatusService orders;
    private final InventoryService inventory;

    public AfterSaleService(OrderStatusMapper flow, ReturnMapper returns, OrderStatusService orders,
                            InventoryService inventory, ChangeEvents changes) {
        this.changes = changes;
        this.flow = flow;
        this.returns = returns;
        this.orders = orders;
        this.inventory = inventory;
    }

    // 所有售后写操作先锁同一笔店铺订单，和发货、确认收货共用串行化入口。
    public String lock(long order, Long buyer, Long shop) {
        String state = flow.lockOrder(order, buyer, shop);
        if (state == null) throw missing();
        return state;
    }

    public void settle(long shop, long order, Long actor, String state, BigDecimal expected, boolean restock) {
        var lines = returns.lockItems(order);
        BigDecimal total = lines.stream().map(i -> i.salePrice().multiply(BigDecimal.valueOf(i.quantity())))
                .reduce(BigDecimal.ZERO, BigDecimal::add);
        if (lines.isEmpty() || expected == null || total.compareTo(expected) != 0 || !returns.paidInFull(order))
            throw conflict("成交明细、实付或退款金额不符，请联系平台核对。");
        orders.transition(order, actor, state, "REFUNDED");
        if (restock) {
            for (var item : lines)
                inventory.refund(shop, item.productId(), actor, order, item.quantity());
        }
    }

    void orderChanged(long order) { changes.order(order, false); }
    void disputeChanged(long order) { changes.order(order, true); }

    static void requireKey(String key) {
        try {
            if (key != null && UUID.fromString(key).toString().equalsIgnoreCase(key)) return;
        } catch (IllegalArgumentException ignored) {
            // 对不完整或格式错误的请求号统一返回输入提示。
        }
        throw invalid("请提供有效的售后请求号。");
    }

    static String required(String input, int limit, String label) {
        String text = input == null ? "" : input.strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > limit)
            throw invalid("请填写 1 至 " + limit + " 字的" + label + "。");
        return text;
    }

    static void changed(int count) {
        if (count != 1) throw conflict("售后进度已变化，请刷新查看。");
    }

    static BusinessException invalid(String message) { return new BusinessException(HttpStatus.BAD_REQUEST, message); }
    static BusinessException conflict(String message) { return new BusinessException(HttpStatus.CONFLICT, message); }
    static BusinessException missing() { return new BusinessException(HttpStatus.NOT_FOUND, "找不到这笔订单或售后申请。"); }
}
