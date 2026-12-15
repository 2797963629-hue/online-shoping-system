package cn.edu.shoppinglab.refund;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ReturnDeadlineMapper {
    record Task(long orderId, long returnId) {}
    record Target(String orderStatus, long shopId) {}
    record Pending(String status, LocalDateTime deadlineAt, BigDecimal refundAmount) {}

    @Select("""
        SELECT t.order_id,t.return_id FROM order_return t JOIN sales_order o ON o.order_id=t.order_id
        LEFT JOIN shop_return_address a ON a.shop_id=o.shop_id
        WHERE t.status IN ('WAIT_ADDRESS','AWAITING_RETURN','RECEIVED')
          AND (t.deadline_at<=NOW(6) OR (t.status='WAIT_ADDRESS' AND a.shop_id IS NOT NULL))
        ORDER BY t.deadline_at,t.return_id LIMIT 100
        """)
    List<Task> due();

    @Select("""
        SELECT t.order_id,t.return_id FROM order_return t JOIN sales_order o ON o.order_id=t.order_id
        WHERE t.status='WAIT_ADDRESS' AND o.shop_id=#{shop} ORDER BY t.return_id LIMIT 100
        """)
    List<Task> waiting(long shop);

    @Select("SELECT order_status,shop_id FROM sales_order WHERE order_id=#{order} FOR UPDATE")
    Target lockOrder(long order);

    @Select("""
        SELECT status,deadline_at,refund_amount FROM order_return
        WHERE order_id=#{orderId} AND return_id=#{returnId} FOR UPDATE
        """)
    Pending lock(Task task);

    @Update("""
        UPDATE order_return SET status='AWAITING_RETURN',return_address=#{address},deadline_at=NOW(6)+INTERVAL 7 DAY
        WHERE return_id=#{id} AND status='WAIT_ADDRESS'
        """)
    int provide(long id, String address);

    @Update("""
        UPDATE order_return SET status='EXPIRED'
        WHERE return_id=#{id} AND status='AWAITING_RETURN' AND deadline_at<=NOW(6)
        """)
    int close(long id);

    @Update("""
        UPDATE order_return SET status='AUTO_REFUNDED',auto_refunded_at=NOW(6)
        WHERE return_id=#{id} AND status IN ('WAIT_ADDRESS','RECEIVED') AND deadline_at<=NOW(6)
        """)
    int timeout(long id);
}
