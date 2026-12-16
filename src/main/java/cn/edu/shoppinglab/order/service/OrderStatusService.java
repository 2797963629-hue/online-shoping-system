package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderStatusService {
    private final ChangeEvents changes;
    private final OrderStatusMapper flow;

    public OrderStatusService(OrderStatusMapper flow, ChangeEvents changes) {
        this.changes = changes;
        this.flow = flow;
    }

    public List<OrderStatusMapper.Event> events(long id, Long user, Long shop) {
        var events = flow.events(id, user, shop);
        if (events.isEmpty()) throw missing();
        return events;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void transition(long id, Long actor, String prior, String next) {
        if (flow.transition(id, prior, next) != 1) throw conflict("订单状态已变更，请刷新查看。");
        flow.log(id, actor, prior, next);
        changes.order(id, "TO_SHIP".equals(next) || "REFUNDED".equals(next));
    }

    private BusinessException missing() { return new BusinessException(HttpStatus.NOT_FOUND, "找不到这笔订单。"); }
    private BusinessException conflict(String message) { return new BusinessException(HttpStatus.CONFLICT, message); }
}
