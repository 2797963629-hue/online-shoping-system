package cn.edu.shoppinglab.shipment;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import cn.edu.shoppinglab.order.service.OrderStatusService;
import cn.edu.shoppinglab.refund.RefundMapper;
import cn.edu.shoppinglab.refund.DisputeMapper;
import cn.edu.shoppinglab.refund.ReturnMapper;
import cn.edu.shoppinglab.shop.ShopMapper;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ShipmentService {
    private final ShipmentMapper shipments;
    private final OrderStatusMapper flow;
    private final OrderStatusService status;
    private final RefundMapper refunds;
    private final ReturnMapper returns;
    private final DisputeMapper disputes;

    public ShipmentService(ShipmentMapper shipments, OrderStatusMapper flow, OrderStatusService status,
                           RefundMapper refunds, ReturnMapper returns, DisputeMapper disputes) {
        this.returns = returns;
        this.disputes = disputes;
        this.shipments = shipments;
        this.flow = flow;
        this.status = status;
        this.refunds = refunds;
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public void ship(ShopMapper.Store store, long id, String number) {
        String tracking = number == null ? "" : number.strip();
        if (!tracking.matches("[A-Za-z0-9][A-Za-z0-9_-]{0,63}"))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请填写 1 至 64 位物流单号，以字母或数字开头，可含短横线和下划线。");
        String state = flow.lockOrder(id, null, store.shopId());
        if (state == null) throw missing();
        if (tracking.equals(shipments.tracking(id))) return;
        if (!state.equals("TO_SHIP")) throw conflict("仅待发货订单可以发货，已发货的物流单号不能覆盖。");
        if ("PENDING".equals(refunds.status(id)) || disputes.pending(id)) throw conflict("退款审核中，暂不能发货。");
        shipments.ship(id, tracking);
        status.transition(id, store.ownerId(), state, "SHIPPED");
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public void receive(long user, long id) {
        String state = flow.lockOrder(id, user, null);
        if (state == null) throw missing();
        if (state.equals("COMPLETED")) return;
        if (!state.equals("SHIPPED")) throw conflict("仅待收货订单可以确认收货。");
        String active = returns.active(id);
        if ((active != null && !"REJECTED".equals(active) && !"EXPIRED".equals(active) && !"INSPECTION_FAILED".equals(active)) || disputes.pending(id))
            throw conflict("正在处理退货或争议，暂不能确认收货。");
        status.transition(id, user, state, "COMPLETED");
    }

    private BusinessException missing() { return new BusinessException(HttpStatus.NOT_FOUND, "找不到这笔订单。"); }
    private BusinessException conflict(String message) { return new BusinessException(HttpStatus.CONFLICT, message); }
}
