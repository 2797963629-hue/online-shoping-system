package cn.edu.shoppinglab.operations;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface OperationsMapper {
    record Backlog(long overdueGroups, long oldestOverdueSeconds) {}

    // 与关单任务共用数据库时间和截止条件，普通一致性读不等待被锁定的结算组。
    @Select("""
        SELECT COUNT(*) AS overdue_groups,
               COALESCE(TIMESTAMPDIFF(SECOND, MIN(expires_at), CURRENT_TIMESTAMP(6)), 0) AS oldest_overdue_seconds
        FROM checkout_group
        WHERE pay_status='UNPAID' AND expires_at<=CURRENT_TIMESTAMP(6)
        """)
    Backlog backlog();
}
