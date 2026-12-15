package cn.edu.shoppinglab.trade;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class PaymentExpiry {
    private static final Logger log = LoggerFactory.getLogger(PaymentExpiry.class);
    private final FulfillmentMapper mapper;
    private final FulfillmentService service;

    public PaymentExpiry(FulfillmentMapper mapper, FulfillmentService service) {
        this.mapper = mapper;
        this.service = service;
    }

    // 每组独立事务。启动后也会补处理停机期间到期的订单。
    @Scheduled(fixedDelay=5000)
    public void closeExpired() {
        for (long id : mapper.overdue()) {
            try { service.settle(id, null, FulfillmentService.Action.EXPIRED); }
            catch (RuntimeException error) { log.error("结算组 {} 超时处理失败，下次重试", id, error); }
        }
    }
}
