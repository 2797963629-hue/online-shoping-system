package cn.edu.shoppinglab.trade;

import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class FulfillmentService {
    private final FulfillmentMapper flow;
    private final InventoryService inventory;
    private final RefundMapper refunds;

    public FulfillmentService(FulfillmentMapper flow, InventoryService inventory, RefundMapper refunds) {
        this.flow = flow;
        this.inventory = inventory;
        this.refunds = refunds;
    }

    public enum Action { PAID, CANCELLED, EXPIRED }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public String settle(long group, Long user, Action action) {
        if ((action == Action.EXPIRED) != (user == null)) throw new IllegalArgumentException();
        String current = flow.lockGroup(group, user);
        if (current == null) throw new ShopInput(HttpStatus.NOT_FOUND, "找不到这笔结算。");
        if (!current.equals("UNPAID")) return current;
        if (flow.decide(group, action.name()) != 1) return current;
        String result = flow.lockGroup(group, user);
        boolean paid = result.equals("PAID");
        Long actor = result.equals("EXPIRED") ? null : user;
        var children = flow.children(group);
        if (children.isEmpty()) throw new IllegalStateException("结算组没有店铺订单");
        for (var order : children) {
            transition(order.orderId(), actor, "UNPAID", paid ? "TO_SHIP" : result);
        }
        if (paid) {
            if (flow.paid(group) != 1) throw new IllegalStateException("付款金额登记失败");
        } else {
            for (var item : flow.releases(group)) {
                inventory.release(item.shopId(), item.productId(), actor, item.orderId(), item.quantity());
            }
        }
        // 超时释放也要提交。由控制器在事务结束后告知付款方结果。
        return result;
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public void ship(ShopMapper.Store store, long id, String number) {
        String tracking = number == null ? "" : number.strip();
        if (!tracking.matches("[A-Za-z0-9][A-Za-z0-9_-]{0,63}"))
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请填写 1 至 64 位物流单号，以字母或数字开头，可含短横线和下划线。");
        String state = flow.lockOrder(id, null, store.shopId());
        if (state == null) throw missing();
        if (tracking.equals(flow.tracking(id))) return;
        if (!state.equals("TO_SHIP")) throw conflict("仅待发货订单可以发货，已发货的物流单号不能覆盖。");
        if ("PENDING".equals(refunds.status(id))) throw conflict("退款审核中，暂不能发货。");
        flow.ship(id, tracking);
        transition(id, store.ownerId(), state, "SHIPPED");
    }

    @Transactional
    public void receive(long user, long id) {
        String state = flow.lockOrder(id, user, null);
        if (state == null) throw missing();
        if (state.equals("COMPLETED")) return;
        if (!state.equals("SHIPPED")) throw conflict("仅待收货订单可以确认收货。");
        transition(id, user, state, "COMPLETED");
    }

    public List<FulfillmentMapper.Event> events(long id, Long user, Long shop) {
        var events = flow.events(id, user, shop);
        if (events.isEmpty()) throw missing();
        return events;
    }

    void transition(long id, Long actor, String prior, String next) {
        if (flow.transition(id, prior, next) != 1) throw conflict("订单状态已变更，请刷新查看。");
        flow.log(id, actor, prior, next);
    }

    private ShopInput missing() { return new ShopInput(HttpStatus.NOT_FOUND, "找不到这笔订单。"); }
    private ShopInput conflict(String message) { return new ShopInput(HttpStatus.CONFLICT, message); }
}
