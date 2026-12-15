package cn.edu.shoppinglab.refund;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface DisputeMapper {
    enum Kind { DIRECT, RETURN, INSPECTION }

    @Select("SELECT EXISTS(SELECT 1 FROM after_sale_dispute WHERE order_id=#{order} AND status='PENDING')")
    boolean pending(long order);

    @Select("SELECT evidence FROM after_sale_dispute WHERE order_id=#{order} AND kind=#{kind} AND (return_id <=> #{returnId})")
    String evidence(long order, Kind kind, Long returnId);

    @Insert("""
        INSERT INTO after_sale_dispute(order_id,kind,refund_id,merchant_reason,evidence)
        SELECT order_id,'DIRECT',refund_id,rejection_reason,#{evidence}
        FROM order_refund WHERE order_id=#{order} AND status='REJECTED'
        """)
    int appealRefund(long order, String evidence);

    @Insert("""
        INSERT INTO after_sale_dispute(order_id,kind,return_id,merchant_reason,evidence)
        SELECT order_id,#{kind},return_id,COALESCE(rejection_reason,inspection_note),#{evidence}
        FROM order_return WHERE order_id=#{order} AND return_id=#{id} AND status=#{status}
        """)
    int appealReturn(long order, long id, Kind kind, String status, String evidence);

    record Case(long disputeId, long orderId, long shopId, String shopName, String orderStatus,
                Kind kind, Long returnId, String status, String reason, String merchantReason, String evidence,
                BigDecimal amount, String carrier, String trackingNo, LocalDateTime requestedAt,
                Long adminId, String decisionNote, LocalDateTime decidedAt, String returnAddress) {}

    String COLUMNS = """
        SELECT d.dispute_id,d.order_id,o.shop_id,o.shop_name,o.order_status,d.kind,d.return_id,d.status,
               COALESCE(r.reason,t.reason) AS reason,d.merchant_reason,d.evidence,
               COALESCE(r.refund_amount,t.refund_amount) AS amount,t.carrier,t.tracking_no,
               d.requested_at,d.admin_id,d.decision_note,d.decided_at,t.return_address
        FROM after_sale_dispute d JOIN sales_order o ON o.order_id=d.order_id
        LEFT JOIN order_refund r ON r.refund_id=d.refund_id AND r.order_id=d.order_id
        LEFT JOIN order_return t ON t.return_id=d.return_id AND t.order_id=d.order_id
        """;

    @Select(COLUMNS + " ORDER BY (d.status='PENDING') DESC,d.dispute_id DESC")
    List<Case> cases();

    @Select("SELECT o.order_id FROM sales_order o WHERE o.order_id=(SELECT order_id FROM after_sale_dispute WHERE dispute_id=#{id}) FOR UPDATE")
    Long lockOrder(long id);

    @Select(COLUMNS + " WHERE d.dispute_id=#{id} FOR UPDATE")
    Case lock(long id);

    @Update("""
        UPDATE after_sale_dispute SET status=#{decision},admin_id=#{admin},decision_note=#{note},decided_at=CURRENT_TIMESTAMP(6)
        WHERE dispute_id=#{id} AND status='PENDING'
        """)
    int decide(long id, long admin, String decision, String note);
}
