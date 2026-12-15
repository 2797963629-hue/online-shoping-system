package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.refund.DisputeMapper.Kind;
import java.util.Objects;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import static cn.edu.shoppinglab.refund.AfterSaleService.*;

@Service
@Transactional(isolation=Isolation.READ_COMMITTED)
public class DisputeService {
    private final DisputeMapper disputes;
    private final AfterSaleService sales;
    private final ReturnMapper returns;

    public DisputeService(DisputeMapper disputes, AfterSaleService sales, ReturnMapper returns) {
        this.disputes = disputes;
        this.sales = sales;
        this.returns = returns;
    }

    public record Appeal(Kind kind, Long returnId, String evidence) {}
    public record Decision(RefundService.Decision decision, String note, String returnAddress) {}

    public void apply(long user, long order, Appeal input) {
        String state = sales.lock(order, user, null);
        Kind kind = input.kind();
        if (kind == null || (kind == Kind.DIRECT) != (input.returnId() == null))
            throw invalid("请选择发生争议的售后申请。");
        String text = required(input.evidence(), 500, "申诉说明");
        String previous = disputes.evidence(order, kind, input.returnId());
        if (previous != null) {
            if (previous.equals(text)) return;
            throw conflict("该环节已提交过平台介入申请。");
        }
        if (kind == Kind.DIRECT) {
            if (!(state.equals("TO_SHIP") || state.equals("LEGACY"))) throw conflict("已发货，请走退货流程。");
            changed(disputes.appealRefund(order, text));
        } else {
            if (!(state.equals("SHIPPED") || state.equals("COMPLETED"))) throw conflict("该订单无法申请介入。");
            String expected = kind == Kind.RETURN ? "REJECTED" : "INSPECTION_FAILED";
            changed(disputes.appealReturn(order, input.returnId(), kind, expected, text));
        }
    }

    public void decide(long admin, long id, Decision input) {
        if (disputes.lockOrder(id) == null) throw missing();
        var row = disputes.lock(id);
        if (input.decision() == null) throw invalid("请选择裁定结果。");
        String note = required(input.note(), 300, "裁定依据");
        boolean approve = input.decision() == RefundService.Decision.APPROVED;
        boolean reopen = approve && row.kind() == Kind.RETURN;
        String address = reopen ? required(input.returnAddress(), 300, "已核实的退货地址及收件信息") : null;
        if (!row.status().equals("PENDING")) {
            if (row.status().equals(input.decision().name()) && row.adminId() == admin
                    && note.equals(row.decisionNote()) && (!reopen || Objects.equals(address, row.returnAddress()))) return;
            throw conflict("该争议已有裁定，不能重复处理。");
        }
        String state = row.orderStatus();
        boolean direct = row.kind() == Kind.DIRECT;
        if (direct ? !(state.equals("TO_SHIP") || state.equals("LEGACY"))
                   : !(state.equals("SHIPPED") || state.equals("COMPLETED")))
            throw conflict("订单状态已变化，无法执行裁定。");
        changed(disputes.decide(id, admin, input.decision().name(), note));
        if (!approve) return;
        // 同意退货只开放寄回。验收争议中的货物未经可售确认，裁定退款也不增加可售库存。
        if (reopen) changed(returns.reopen(row.returnId(), address));
        else sales.settle(row.shopId(), row.orderId(), admin, state, row.amount(), direct);
    }
}
