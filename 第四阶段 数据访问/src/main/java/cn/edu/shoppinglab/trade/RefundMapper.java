package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface RefundMapper {
    record Application(long orderId, String loginName, String productName, int quantity,
                       BigDecimal refundAmount, String reason, String status, LocalDateTime requestedAt,
                       String rejectionReason) {}
    record Line(long productId, int quantity) {}

    @Select("SELECT order_id FROM sales_order WHERE order_id=#{id} AND user_id=#{user} FOR UPDATE")
    Long lockOwnedOrder(long id, long user);

    @Select("SELECT status FROM order_refund WHERE order_id=#{id}")
    String status(long id);

    @Insert("""
        INSERT INTO order_refund(order_id, reason, refund_amount)
        SELECT order_id, #{reason}, quantity * sale_price FROM order_item WHERE order_id=#{id}
        """)
    int apply(long id, String reason);

    @Select("SELECT r.status FROM order_refund r JOIN sales_order o ON o.order_id=r.order_id WHERE r.order_id=#{id} AND o.shop_id=#{shopId} FOR UPDATE")
    String lockRefund(long shopId, long id);

    @Select("SELECT product_id, quantity FROM order_item WHERE order_id=#{id}")
    Line line(long id);

    @Update("""
        UPDATE order_refund SET status=#{status}, reviewed_by=#{admin}, reviewed_at=CURRENT_TIMESTAMP(6),
                                rejection_reason=#{reason}
        WHERE order_id=#{id}
        """)
    void decide(long id, long admin, String status, String reason);

    @Select("""
        SELECT r.order_id, u.login_name, d.product_name, d.quantity, r.refund_amount,
               r.reason, r.status, r.requested_at, r.rejection_reason
        FROM order_refund r JOIN v_order_detail d ON d.order_id=r.order_id
        JOIN user_account u ON u.user_id=d.user_id
        WHERE d.shop_id=#{shopId}
        ORDER BY (r.status='PENDING') DESC, r.requested_at DESC, r.order_id DESC
        """)
    List<Application> applications(long shopId);
}
