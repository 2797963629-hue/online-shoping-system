package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.inventory.InventoryService;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import cn.edu.shoppinglab.order.service.OrderStatusService;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RefundService {
    public enum Decision { APPROVED, REJECTED }
    private final RefundMapper refunds;
    private final InventoryService inventory;

    private final OrderStatusMapper flow;
    private final OrderStatusService orderStatus;

    public RefundService(RefundMapper refunds, InventoryService inventory,
                         OrderStatusMapper flow, OrderStatusService orderStatus) {
        this.flow = flow;
        this.orderStatus = orderStatus;
        this.refunds = refunds;
        this.inventory = inventory;
    }

    private String reason(String input) {
        String text = input == null ? "" : input.strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > 200)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请填写 1 至 200 字的原因。");
        return text;
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public void apply(long user, long orderId, String input) {
        String text = reason(input);
        String state = flow.lockOrder(orderId, user, null);
        if (state == null)
            throw new BusinessException(HttpStatus.NOT_FOUND, "找不到这笔订单。");
        if (refunds.status(orderId) != null) return;
        if (!state.equals("LEGACY") && !state.equals("TO_SHIP"))
            throw new BusinessException(HttpStatus.CONFLICT, "仅历史成交和已付款未发货的订单可以申请整单退款。");
        if (refunds.apply(orderId, text) != 1)
            throw new BusinessException(HttpStatus.CONFLICT, "订单缺少成交明细，无法退款。");
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public void review(long shopId, long reviewer, long orderId, Decision decision, String rejectionReason) {
        if (decision == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择审核结果。");
        String note = decision == Decision.REJECTED ? reason(rejectionReason) : null;
        String state = flow.lockOrder(orderId, null, shopId);
        if (state == null) throw new BusinessException(HttpStatus.NOT_FOUND, "找不到退款申请。");
        String status = refunds.lockRefund(shopId, orderId);
        if (status == null) throw new BusinessException(HttpStatus.NOT_FOUND, "找不到退款申请。");
        if (status.equals(decision.name())) return;
        if (!status.equals("PENDING")) throw new BusinessException(HttpStatus.CONFLICT, "这笔退款已有审核结果，请刷新查看。");
        if (decision == Decision.APPROVED) {
            if (!state.equals("TO_SHIP") && !state.equals("LEGACY"))
                throw new BusinessException(HttpStatus.CONFLICT, "该订单不支持直接退款入库。");
            orderStatus.transition(orderId, reviewer, state, "REFUNDED");
            for (var line : refunds.lines(orderId))
                inventory.trade(shopId, line.productId(), reviewer, orderId, line.quantity());
        }
        refunds.decide(orderId, reviewer, decision.name(), note);
    }
}
