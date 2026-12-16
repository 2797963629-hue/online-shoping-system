package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.refund.DisputeMapper.Kind;
import java.util.Map;
import java.util.Set;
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

    private final ReturnAddressMapper addresses;

    public DisputeService(DisputeMapper disputes, AfterSaleService sales, ReturnMapper returns,
                          ReturnAddressMapper addresses) {
        this.addresses = addresses;
        this.disputes = disputes;
        this.sales = sales;
        this.returns = returns;
    }

    public record Appeal(Kind kind, Long returnId, String evidence) {}
    public record Proof(String text) {}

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
        sales.disputeChanged(order);
    }

    private DisputeMapper.Review lockCase(long id) {
        Long order = disputes.lockOrder(id);
        if (order == null) throw missing();
        return disputes.lock(id, order);
    }

    public void requestProof(long admin, long id, Proof input) {
        var row = lockCase(id);
        String text = required(input.text(), 300, "举证要求");
        if (text.equals(row.proofRequest()) && row.requestedBy() == admin) return;
        changed(disputes.ask(id, admin, text));
        sales.disputeChanged(row.orderId());
    }

    public void submitProof(Long user, Long shop, long order, long id, Proof input) {
        sales.lock(order, user, shop);
        var row = disputes.lock(id, order);
        if (row == null) throw missing();
        String text = required(input.text(), 500, "补充凭证");
        if (text.equals(user != null ? row.buyerProof() : row.merchantProof())) return;
        changed(user != null ? disputes.submitBuyer(id, text) : disputes.submitMerchant(id, text));
        sales.disputeChanged(order);
    }

    public void decide(long admin, long id, Map<String,String> input) {
        var row = lockCase(id);
        if (!Set.of("decision","note").equals(input.keySet()))
            throw invalid("请仅提交裁定结果和裁定依据。");
        String decision = input.get("decision");
        boolean approve = "APPROVED".equals(decision);
        if (!approve && !"REJECTED".equals(decision)) throw invalid("请选择裁定结果。");
        String note = required(input.get("note"), 300, "裁定依据");
        if (!row.status().equals("PENDING")) {
            if (row.status().equals(decision) && row.adminId() == admin
                    && note.equals(row.decisionNote())) return;
            throw conflict("该争议已有裁定，不能重复处理。");
        }
        String state = row.orderStatus();
        if (row.proofOpen() && (row.buyerProof() == null || row.merchantProof() == null))
            throw conflict("请等待双方提交凭证或举证期限结束。");
        boolean direct = row.kind() == Kind.DIRECT;
        if (direct ? !(state.equals("TO_SHIP") || state.equals("LEGACY"))
                   : !(state.equals("SHIPPED") || state.equals("COMPLETED")))
            throw conflict("订单状态已变化，无法执行裁定。");
        changed(disputes.decide(id, admin, decision, note));
        if (!approve || row.kind() == Kind.RETURN) sales.disputeChanged(row.orderId());
        if (!approve) return;
        // 同意退货只开放寄回。验收争议中的货物未经可售确认，裁定退款也不增加可售库存。
        if (row.kind() == Kind.RETURN) {
            var address = addresses.snapshot(row.shopId());
            changed(returns.reopen(row.returnId(), address == null ? null : address.snapshot()));
        } else {
            sales.settle(row.shopId(), row.orderId(), admin, state, row.amount(), direct);
        }
    }
}
