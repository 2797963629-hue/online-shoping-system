package cn.edu.shoppinglab.payment;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.inventory.InventoryService;
import cn.edu.shoppinglab.order.service.OrderStatusService;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class PaymentService {
    private final PaymentMapper flow;
    private final InventoryService inventory;
    private final OrderStatusService status;

    public PaymentService(PaymentMapper flow, InventoryService inventory, OrderStatusService status) {
        this.flow = flow;
        this.inventory = inventory;
        this.status = status;
    }

    public enum Action { PAID, CANCELLED, EXPIRED }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public String settle(long group, Long user, Action action) {
        if ((action == Action.EXPIRED) != (user == null)) throw new IllegalArgumentException();
        String current = flow.lockGroup(group, user);
        if (current == null) throw new BusinessException(HttpStatus.NOT_FOUND, "找不到这笔结算。");
        if (!current.equals("UNPAID")) return current;
        if (flow.decide(group, action.name()) != 1) return current;
        String result = flow.lockGroup(group, user);
        boolean paid = result.equals("PAID");
        Long actor = result.equals("EXPIRED") ? null : user;
        var children = flow.children(group);
        if (children.isEmpty()) throw new IllegalStateException("结算组没有店铺订单");
        for (var order : children) {
            status.transition(order.orderId(), actor, "UNPAID", paid ? "TO_SHIP" : result);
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
}
