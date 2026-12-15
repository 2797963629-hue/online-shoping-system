package cn.edu.shoppinglab.refund;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

@Component
public class ReturnDeadlineScheduler {
    private static final Logger log = LoggerFactory.getLogger(ReturnDeadlineScheduler.class);
    private final ReturnDeadlineMapper tasks;
    private final ReturnService service;

    public ReturnDeadlineScheduler(ReturnDeadlineMapper tasks, ReturnService service) {
        this.tasks = tasks;
        this.service = service;
    }

    @Scheduled(fixedDelay=10000)
    public void sweep() {
        tasks.due().forEach(this::advance);
    }

    // 地址保存已提交后再逐单推进，不在持有店铺地址行锁时反向锁订单。
    public void addressSaved(long shop) {
        tasks.waiting(shop).forEach(this::advance);
    }

    private void advance(ReturnDeadlineMapper.Task task) {
        try {
            service.advance(task);
        } catch (RuntimeException error) {
            log.error("退货单 {} 执行失败，稍后重试", task.returnId(), error);
        }
    }
}
