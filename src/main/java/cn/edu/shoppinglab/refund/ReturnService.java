package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.shop.ShopMapper.Store;
import java.util.Objects;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import static cn.edu.shoppinglab.refund.AfterSaleService.*;

@Service
@Transactional(isolation=Isolation.READ_COMMITTED)
public class ReturnService {
    private final AfterSaleService sales;
    private final ReturnMapper returns;
    private final RefundMapper refunds;

    private final ReturnAddressMapper addresses;
    private final ReturnDeadlineMapper deadlines;
    private final DisputeMapper disputes;

    public ReturnService(AfterSaleService sales, ReturnMapper returns, RefundMapper refunds,
                         ReturnAddressMapper addresses, ReturnDeadlineMapper deadlines, DisputeMapper disputes) {
        this.addresses = addresses;
        this.deadlines = deadlines;
        this.disputes = disputes;
        this.sales = sales;
        this.returns = returns;
        this.refunds = refunds;
    }

    public void apply(long user, long order, String key, String reason) {
        String state = sales.lock(order, user, null);
        String text = required(reason, 200, "整单退货原因");
        requireKey(key);
        String previous = returns.previous(order, key);
        if (previous != null) {
            if (!previous.equals(text)) throw conflict("该退货请求号已使用。");
            return;
        }
        String direct = refunds.status(order);
        if (!(state.equals("SHIPPED") || state.equals("COMPLETED")) || (direct != null && !direct.equals("REJECTED")))
            throw conflict("仅已发货或已完成的订单可以申请整单退货。");
        if (returns.active(order) != null) throw conflict("该订单已有退货记录，请查看售后进度。");
        changed(returns.apply(order, key, text));
        sales.orderChanged(order);
    }

    private ReturnMapper.Request request(long order, long id) {
        var row = returns.lock(order, id);
        if (row == null) throw missing();
        return row;
    }

    public void withdraw(long user, long order, long id) {
        sales.lock(order, user, null);
        var row = request(order, id);
        if ("WITHDRAWN".equals(row.status())) return;
        changed(returns.withdraw(id));
        sales.orderChanged(order);
    }

    public void review(Store shop, long order, long id, RefundService.Decision decision, String reason) {
        sales.lock(order, null, shop.shopId());
        var row = request(order, id);
        if (decision == null) throw invalid("请选择审核结果。");
        boolean agreed = decision == RefundService.Decision.APPROVED;
        String target = agreed ? "AWAITING_RETURN" : "REJECTED";
        if (agreed && row.returnAddress() != null) return;
        var saved = agreed ? addresses.snapshot(shop.shopId()) : null;
        if (agreed && saved == null) throw conflict("请在店铺设置中保存退货地址后再同意寄回。");
        String destination = agreed ? saved.snapshot() : null;
        String rejection = agreed ? null : required(reason, 200, "拒绝原因");
        if (!agreed && rejection.equals(row.rejectionReason())) return;
        changed(returns.review(id, shop.ownerId(), target, destination, rejection));
        sales.orderChanged(order);
    }

    public void send(long user, long order, long id, String carrier, String trackingNo) {
        sales.lock(order, user, null);
        var row = request(order, id);
        String company = required(carrier, 40, "快递公司");
        String number = required(trackingNo, 64, "寄回单号");
        if (!number.matches("[A-Za-z0-9][A-Za-z0-9_-]{0,63}"))
            throw invalid("寄回单号须以字母或数字开头，可含短横线和下划线。");
        if (company.equals(row.carrier()) && number.equals(row.trackingNo())) return;
        changed(returns.send(id, company, number));
        sales.orderChanged(order);
    }

    public void receive(Store shop, long order, long id) {
        sales.lock(order, null, shop.shopId());
        if (request(order, id).receivedAt() != null) return;
        changed(returns.receive(id));
        sales.orderChanged(order);
    }

    public void inspect(Store shop, long order, long id, RefundService.Decision decision, String note) {
        String state = sales.lock(order, null, shop.shopId());
        var row = request(order, id);
        if (decision == null) throw invalid("请选择验收结果。");
        boolean passed = decision == RefundService.Decision.APPROVED;
        String target = passed ? "REFUNDED" : "INSPECTION_FAILED";
        String result = passed && (note == null || note.isBlank()) ? null : required(note, 200, "验收说明");
        if (target.equals(row.status()) && Objects.equals(result, row.inspectionNote())) return;
        if (!state.equals("SHIPPED") && !state.equals("COMPLETED")) throw conflict("当前订单无法验收。");
        changed(returns.inspect(id, shop.ownerId(), target, result));
        if (passed) {
            sales.settle(shop.shopId(), order, shop.ownerId(), state, row.refundAmount(), true);
        } else {
            // 收到破损等异常只触发复核。店主不能自行推翻平台已生效的寄回裁定。
            changed(disputes.reportDamage(order, id, result));
            sales.disputeChanged(order);
        }
    }

    public void advance(ReturnDeadlineMapper.Task task) {
        var order = deadlines.lockOrder(task.orderId());
        if (order == null || !("SHIPPED".equals(order.orderStatus()) || "COMPLETED".equals(order.orderStatus()))) return;
        var row = deadlines.lock(task);
        if (row == null) return;
        if ("AWAITING_RETURN".equals(row.status())) {
            if (deadlines.close(task.returnId()) == 1) sales.orderChanged(task.orderId());
            return;
        }
        if ("WAIT_ADDRESS".equals(row.status())) {
            var saved = addresses.snapshot(order.shopId());
            if (saved != null && !saved.updatedAt().isAfter(row.deadlineAt())) {
                changed(deadlines.provide(task.returnId(), saved.snapshot()));
                sales.orderChanged(task.orderId());
                return;
            }
        }
        if (deadlines.timeout(task.returnId()) == 1) {
            // 逾期退款没有可售验收依据，保留待核实提示，不自动增加库存。
            sales.settle(order.shopId(), task.orderId(), null, order.orderStatus(), row.refundAmount(), false);
        }
    }
}
