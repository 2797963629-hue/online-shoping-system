package cn.edu.shoppinglab.refund;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface RefundMapper {
    record Application(long refundId, long orderId, String loginName, String productName, long quantity,
                       BigDecimal refundAmount, String reason, String status, LocalDateTime requestedAt,
                       String rejectionReason, String disputeStatus, String decisionNote) {}
    record Pending(long refundId, String status, BigDecimal refundAmount) {}

    @Select("SELECT status FROM order_refund WHERE active_order=#{id}")
    String status(long id);

    @Select("SELECT reason FROM order_refund WHERE order_id=#{id} AND request_id=UUID_TO_BIN(#{key})")
    String previous(long id, String key);

    @Select("SELECT EXISTS(SELECT 1 FROM order_refund WHERE order_id=#{id} AND status='WITHDRAWN')")
    boolean resubmitted(long id);

    @Insert("""
        INSERT INTO order_refund(order_id,request_id,reason,refund_amount)
        SELECT order_id,UUID_TO_BIN(#{key}),#{reason},SUM(quantity * sale_price)
        FROM order_item WHERE order_id=#{id} GROUP BY order_id
        """)
    int apply(long id, String key, String reason);

    @Select("SELECT refund_id,status,refund_amount FROM order_refund WHERE active_order=#{order} FOR UPDATE")
    Pending lockRefund(long order);

    @Select("SELECT status FROM order_refund WHERE order_id=#{order} AND refund_id=#{id}")
    String attempt(long order, long id);

    @Update("""
        UPDATE order_refund SET status='WITHDRAWN',withdrawn_at=CURRENT_TIMESTAMP(6)
        WHERE refund_id=#{id} AND status='PENDING'
        """)
    int withdraw(long id);

    @Update("""
        UPDATE order_refund SET status=#{status}, reviewed_by=#{reviewer}, reviewed_at=CURRENT_TIMESTAMP(6),
                                rejection_reason=#{reason}
        WHERE refund_id=#{id} AND status='PENDING'
        """)
    int decide(long id, long reviewer, String status, String reason);

    @Select("""
        SELECT r.refund_id,r.order_id,u.login_name,
               IF(COUNT(*)=1, MIN(d.product_name), CONCAT(MIN(d.product_name),' 等 ',COUNT(*),' 种商品')) AS product_name,
               SUM(d.quantity) AS quantity, r.refund_amount,
               r.reason,r.status,r.requested_at,r.rejection_reason,a.status AS dispute_status,a.decision_note
        FROM order_refund r JOIN v_order_detail d ON d.order_id=r.order_id
        JOIN user_account u ON u.user_id=d.user_id
        LEFT JOIN after_sale_dispute a ON a.refund_id=r.refund_id
        WHERE d.shop_id=#{shopId}
        GROUP BY r.refund_id,u.login_name,a.status,a.decision_note
        ORDER BY (r.status='PENDING') DESC,r.requested_at DESC,r.refund_id DESC
        """)
    List<Application> applications(long shopId);
}
