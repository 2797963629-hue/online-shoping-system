package cn.edu.shoppinglab.trade;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RefundService {
    public enum Decision { APPROVED, REJECTED }
    private final RefundMapper refunds;
    private final ManagementMapper products;

    public RefundService(RefundMapper refunds, ManagementMapper products) {
        this.refunds = refunds;
        this.products = products;
    }

    private String reason(String input) {
        String text = input == null ? "" : input.strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > 200)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请填写 1 至 200 字的原因。");
        return text;
    }

    @Transactional
    public void apply(long user, long orderId, String input) {
        String text = reason(input);
        if (refunds.lockOwnedOrder(orderId, user) == null)
            throw new ShopInput(HttpStatus.NOT_FOUND, "找不到这笔订单。");
        if (refunds.status(orderId) != null) return;
        if (refunds.apply(orderId, text) != 1)
            throw new ShopInput(HttpStatus.CONFLICT, "订单缺少成交明细，无法退款。");
    }

    @Transactional
    public void review(long shopId, long reviewer, long orderId, Decision decision, String rejectionReason) {
        if (decision == null) throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择审核结果。");
        String note = decision == Decision.REJECTED ? reason(rejectionReason) : null;
        String status = refunds.lockRefund(shopId, orderId);
        if (status == null) throw new ShopInput(HttpStatus.NOT_FOUND, "找不到退款申请。");
        if (status.equals(decision.name())) return;
        if (!status.equals("PENDING")) throw new ShopInput(HttpStatus.CONFLICT, "这笔退款已有审核结果，请刷新查看。");
        if (decision == Decision.APPROVED) {
            var line = refunds.line(orderId);
            if (products.adjustStock(shopId, line.productId(), line.quantity()) != 1)
                throw new ShopInput(HttpStatus.CONFLICT, "库存已达上限，退款仍待审核。");
        }
        refunds.decide(orderId, reviewer, decision.name(), note);
    }
}
