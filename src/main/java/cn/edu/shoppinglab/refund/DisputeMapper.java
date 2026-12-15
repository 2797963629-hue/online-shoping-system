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

    @Insert("""
        INSERT INTO after_sale_dispute(order_id,kind,return_id,merchant_reason,evidence,opened_by_role)
        SELECT order_id,'INSPECTION',return_id,inspection_note,#{note},'MERCHANT' FROM order_return
        WHERE order_id=#{order} AND return_id=#{id} AND status='INSPECTION_FAILED'
        """)
    int reportDamage(long order, long id, String note);

    @Update("""
        UPDATE after_sale_dispute SET proof_request=#{request},requested_by=#{admin},proof_deadline=NOW(6)+INTERVAL 48 HOUR
        WHERE dispute_id=#{id} AND status='PENDING' AND proof_request IS NULL
        """)
    int ask(long id, long admin, String request);

    @Update("""
        UPDATE after_sale_dispute SET buyer_proof=#{proof}
        WHERE dispute_id=#{id} AND status='PENDING' AND proof_deadline>NOW(6) AND buyer_proof IS NULL
        """)
    int submitBuyer(long id, String proof);

    @Update("""
        UPDATE after_sale_dispute SET merchant_proof=#{proof}
        WHERE dispute_id=#{id} AND status='PENDING' AND proof_deadline>NOW(6) AND merchant_proof IS NULL
        """)
    int submitMerchant(long id, String proof);

    record Case(long disputeId, long orderId, long shopId, String shopName, String orderStatus,
                Kind kind, Long returnId, String status, String reason, String merchantReason, String evidence,
                BigDecimal amount, String carrier, String trackingNo, LocalDateTime requestedAt,
                Long adminId, String decisionNote, LocalDateTime decidedAt, String openedByRole,
                String proofRequest, Long requestedBy, LocalDateTime proofDeadline, boolean proofOpen,
                String buyerProof, String merchantProof, LocalDateTime createdAt, LocalDateTime paidAt,
                String outboundTracking, LocalDateTime shippedAt, LocalDateTime receivedAt, String items) {}

    @Select("""
        SELECT /*+ SET_VAR(group_concat_max_len=1048576) */ d.dispute_id,d.order_id,o.shop_id,o.shop_name,o.order_status,d.kind,d.return_id,d.status,
               COALESCE(r.reason,t.reason) AS reason,d.merchant_reason,d.evidence,
               COALESCE(r.refund_amount,t.refund_amount) AS amount,t.carrier,t.tracking_no,
               d.requested_at,d.admin_id,d.decision_note,d.decided_at,d.opened_by_role,
               d.proof_request,d.requested_by,d.proof_deadline,IFNULL(d.proof_deadline>NOW(6),0) AS proof_open,
               d.buyer_proof,d.merchant_proof,o.created_at,p.paid_at,s.tracking_no AS outbound_tracking,
               s.shipped_at,t.received_at,
               (SELECT GROUP_CONCAT(CONCAT(i.product_name,' × ',i.quantity,' · 单价 ¥',i.sale_price)
                   ORDER BY i.product_id SEPARATOR ' / ') FROM order_item i WHERE i.order_id=d.order_id) AS items
        FROM after_sale_dispute d JOIN sales_order o ON o.order_id=d.order_id
        LEFT JOIN payment_record p ON p.group_id=o.group_id
        LEFT JOIN shipment s ON s.order_id=o.order_id
        LEFT JOIN order_refund r ON r.refund_id=d.refund_id AND r.order_id=d.order_id
        LEFT JOIN order_return t ON t.return_id=d.return_id AND t.order_id=d.order_id
        ORDER BY (d.status='PENDING') DESC,d.dispute_id DESC
        """)
    List<Case> cases();

    @Select("SELECT o.order_id FROM sales_order o WHERE o.order_id=(SELECT order_id FROM after_sale_dispute WHERE dispute_id=#{id}) FOR UPDATE")
    Long lockOrder(long id);

    record Review(long orderId, long shopId, String orderStatus, Kind kind, Long returnId, String status,
                  BigDecimal amount, Long adminId, String decisionNote, String proofRequest, Long requestedBy,
                  boolean proofOpen, String buyerProof, String merchantProof) {}

    @Select("""
        SELECT d.order_id,o.shop_id,o.order_status,d.kind,d.return_id,d.status,
               COALESCE(r.refund_amount,t.refund_amount) AS amount,d.admin_id,d.decision_note,
               d.proof_request,d.requested_by,IFNULL(d.proof_deadline>NOW(6),0) AS proof_open,
               d.buyer_proof,d.merchant_proof
        FROM after_sale_dispute d JOIN sales_order o ON o.order_id=d.order_id
        LEFT JOIN order_refund r ON r.refund_id=d.refund_id AND r.order_id=d.order_id
        LEFT JOIN order_return t ON t.return_id=d.return_id AND t.order_id=d.order_id
        WHERE d.dispute_id=#{id} AND d.order_id=#{order} FOR UPDATE
        """)
    Review lock(long id, long order);

    @Update("""
        UPDATE after_sale_dispute SET status=#{decision},admin_id=#{admin},decision_note=#{note},decided_at=CURRENT_TIMESTAMP(6)
        WHERE dispute_id=#{id} AND status='PENDING'
        """)
    int decide(long id, long admin, String decision, String note);
}
