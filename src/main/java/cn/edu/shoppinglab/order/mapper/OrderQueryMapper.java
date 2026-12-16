package cn.edu.shoppinglab.order.mapper;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface OrderQueryMapper {
    record Row(long groupId, String source, long orderId, LocalDateTime createdAt, String loginName,
               long shopId, String shopName, String recipient, String phone, String location,
               long productId, String productName, String nameSource, int quantity, BigDecimal salePrice,
               boolean hasImage, long editVersion,
               Long refundId, String refundStatus, String refundReason, String rejectionReason, BigDecimal refundAmount,
               String payStatus, String orderStatus, Long deadlineMs, LocalDateTime paidAt,
               String trackingNo, LocalDateTime shippedAt,
               Long returnId, String returnStatus, String returnReason, BigDecimal returnAmount,
               LocalDateTime requestedAt, String returnAddress, String returnRejection, LocalDateTime reviewedAt,
               String carrier, String returnTrackingNo, LocalDateTime sentAt, String inspectionNote,
               LocalDateTime inspectedAt, LocalDateTime withdrawnAt, LocalDateTime returnDeadline,
               LocalDateTime receivedAt, LocalDateTime autoRefundedAt,
               Long disputeId, String disputeKind, String disputeStatus, String evidence, String decisionNote,
               LocalDateTime decidedAt, String openedByRole, String proofRequest, LocalDateTime proofDeadline,
               boolean proofOpen, String buyerProof, String merchantProof) {}

    // 仅允许本人或本店查询。一次读取所有明细，按子订单聚合，避免金额和退款重复。
    @Select("""
        SELECT d.group_id,d.source,d.order_id,d.created_at,u.login_name,d.shop_id,d.shop_name,
               d.recipient,d.phone,d.location,d.product_id,d.product_name,d.name_source,d.quantity,d.sale_price,
               COALESCE(v.has_image,0) AS has_image,COALESCE(v.edit_version,0) AS edit_version,
               r.refund_id,IF(o.order_status='REFUNDED','APPROVED',r.status) AS refund_status,
               IF(o.order_status='REFUNDED',COALESCE(t.reason,r.reason),r.reason) AS refund_reason,
               IF(t.return_id IS NULL,r.rejection_reason,NULL) AS rejection_reason,
               IF(o.order_status='REFUNDED',COALESCE(t.refund_amount,r.refund_amount),r.refund_amount) AS refund_amount,
               g.pay_status,o.order_status,CAST(UNIX_TIMESTAMP(g.expires_at)*1000 AS UNSIGNED) AS deadline_ms,
               p.paid_at,s.tracking_no,s.shipped_at,
               t.return_id,t.status AS return_status,t.reason AS return_reason,t.refund_amount AS return_amount,
               t.requested_at,t.return_address,t.rejection_reason AS return_rejection,t.reviewed_at,t.carrier,
               t.tracking_no AS return_tracking_no,t.sent_at,t.inspection_note,t.inspected_at,t.withdrawn_at,
               t.deadline_at AS return_deadline,t.received_at,t.auto_refunded_at,
               a.dispute_id,a.kind AS dispute_kind,a.status AS dispute_status,a.evidence,a.decision_note,a.decided_at,
               a.opened_by_role,a.proof_request,a.proof_deadline,IFNULL(a.proof_deadline>NOW(6),0) AS proof_open,
               a.buyer_proof,a.merchant_proof
        FROM v_order_detail d JOIN user_account u ON u.user_id=d.user_id
        LEFT JOIN v_active_product v ON v.product_id=d.product_id
        JOIN sales_order o ON o.order_id=d.order_id JOIN checkout_group g ON g.group_id=d.group_id
        LEFT JOIN payment_record p ON p.group_id=d.group_id LEFT JOIN shipment s ON s.order_id=d.order_id
        LEFT JOIN order_refund r ON r.active_order=d.order_id
        LEFT JOIN order_return t ON t.return_id=(
            SELECT MAX(h.return_id) FROM order_return h WHERE h.order_id=d.order_id)
        LEFT JOIN after_sale_dispute a ON a.dispute_id=(
            SELECT MAX(h.dispute_id) FROM after_sale_dispute h
            WHERE h.order_id=d.order_id AND h.return_id <=> t.return_id)
        WHERE (d.user_id=#{user} OR d.shop_id=#{shop})
          AND (#{id} IS NULL OR d.order_id=#{id}) AND (#{group} IS NULL OR d.group_id=#{group})
          AND (#{returnsOnly}=0 OR t.return_id IS NOT NULL)
        ORDER BY d.created_at DESC,d.order_id DESC,d.product_id
        """)
    List<Row> rows(Long user, Long shop, Long id, Long group, boolean returnsOnly);
}
