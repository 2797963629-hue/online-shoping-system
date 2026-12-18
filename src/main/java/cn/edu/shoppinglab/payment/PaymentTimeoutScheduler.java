package cn.edu.shoppinglab.payment;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class PaymentTimeoutScheduler {
    private static final Logger log = LoggerFactory.getLogger(PaymentTimeoutScheduler.class);
    private static final int MAX_BATCHES = 5;
    private final PaymentMapper mapper;
    private final PaymentService service;

    public PaymentTimeoutScheduler(PaymentMapper mapper, PaymentService service) {
        this.mapper = mapper;
        this.service = service;
    }

    // 每组独立事务。启动后也会补处理停机期间到期的订单。
    @Scheduled(fixedDelay=5000)
    public void closeExpired() {
        // 优先清理已经到期的组。限制单次扫描工作量，避免持续积压占住调度线程。
        for (int batch = 0; batch < MAX_BATCHES; batch++) {
            var ids = mapper.overdue();
            boolean failed = false;
            for (long id : ids) {
                try {
                    service.settle(id, null, PaymentService.Action.EXPIRED);
                } catch (RuntimeException error) {
                    failed = true;
                    log.error("结算组 {} 超时处理失败，下次重试", id, error);
                }
            }
            // 失败行仍位于队首。先完成同批其他组，留给下一轮重试。
            if (failed || ids.size() < PaymentMapper.OVERDUE_BATCH_SIZE) return;
        }
    }
}
