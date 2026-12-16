package cn.edu.shoppinglab.refund;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import static cn.edu.shoppinglab.refund.AfterSaleService.*;

@Service
@Transactional(isolation=Isolation.READ_COMMITTED)
public class RefundService {
    public enum Decision { APPROVED, REJECTED }
    private final RefundMapper refunds;
    private final AfterSaleService sales;

    public RefundService(RefundMapper refunds, AfterSaleService sales) {
        this.refunds = refunds;
        this.sales = sales;
    }

    public void apply(long user, long order, String key, String reason) {
        String state = sales.lock(order, user, null);
        String text = required(reason, 200, "退款原因");
        // 兼容旧客户端的首次申请。撤销后必须带新请求号，避免重放旧请求。
        if (key != null) {
            requireKey(key);
            String previous = refunds.previous(order, key);
            if (previous != null) {
                if (previous.equals(text)) return;
                throw conflict("该请求号已用于其他退款申请。");
            }
        } else if (refunds.resubmitted(order)) throw conflict("请刷新订单后重新提交。");
        if (!state.equals("LEGACY") && !state.equals("TO_SHIP")) {
            if (key == null && "APPROVED".equals(refunds.status(order))) return;
            throw conflict("仅历史成交和已付款未发货的订单可以申请直接退款。");
        }
        if (refunds.status(order) != null) {
            if (key == null) return;
            throw conflict("订单已有退款记录，请刷新进度。");
        }
        changed(refunds.apply(order, key, text));
        sales.orderChanged(order);
    }

    public void withdraw(long user, long order, long id) {
        sales.lock(order, user, null);
        String previous = refunds.attempt(order, id);
        if (previous == null) throw missing();
        if ("WITHDRAWN".equals(previous)) return;
        changed(refunds.withdraw(id));
        sales.orderChanged(order);
    }

    public void review(long shop, long reviewer, long order, Long id, Decision decision, String rejectionReason) {
        if (decision == null) throw invalid("请选择审核结果。");
        String note = decision == Decision.REJECTED ? required(rejectionReason, 200, "拒绝原因") : null;
        String state = sales.lock(order, null, shop);
        var row = refunds.lockRefund(order);
        if (row == null) throw missing();
        if (id == null ? refunds.resubmitted(order) : id != row.refundId())
            throw conflict("该订单已重新申请退款，请刷新申请。");
        if (row.status().equals(decision.name())) return;
        if (!row.status().equals("PENDING")) throw conflict("这笔退款已有审核结果，请刷新查看。");
        if (!state.equals("TO_SHIP") && !state.equals("LEGACY")) throw conflict("该订单不支持直接退款。");
        changed(refunds.decide(row.refundId(), reviewer, decision.name(), note));
        if (decision == Decision.APPROVED)
            sales.settle(shop, order, reviewer, state, row.refundAmount(), true);
        else sales.orderChanged(order);
    }
}
