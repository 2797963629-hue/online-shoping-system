package cn.edu.shoppinglab.payment;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class PaymentTimeoutScheduler {
    private static final Logger log = LoggerFactory.getLogger(PaymentTimeoutScheduler.class);
    private final PaymentMapper mapper;
    private final PaymentService service;

    public PaymentTimeoutScheduler(PaymentMapper mapper, PaymentService service) {
        this.mapper = mapper;
        this.service = service;
    }

    // 每组独立事务。启动后也会补处理停机期间到期的订单。
    @Scheduled(fixedDelay=5000)
    public void closeExpired() {
        for (long id : mapper.overdue()) {
            try { service.settle(id, null, PaymentService.Action.EXPIRED); }
            catch (RuntimeException error) { log.error("结算组 {} 超时处理失败，下次重试", id, error); }
        }
    }
}
