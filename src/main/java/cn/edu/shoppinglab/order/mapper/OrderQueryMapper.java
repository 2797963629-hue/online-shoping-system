package cn.edu.shoppinglab.order.mapper;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface OrderQueryMapper {
    record Header(long orderId, LocalDateTime createdAt) {}

    // 与发货服务的复核条件一致，概览和列表共用。别名 o 为店铺订单。
    String SHIPPABLE = """
        o.order_status='TO_SHIP'
        AND NOT EXISTS (SELECT 1 FROM order_refund r WHERE r.active_order=o.order_id AND r.status='PENDING')
        AND NOT EXISTS (SELECT 1 FROM after_sale_dispute d WHERE d.order_id=o.order_id AND d.status='PENDING')
        """;

    @Select("""
        <script>
        SELECT o.order_id,o.created_at FROM sales_order o
        WHERE o.shop_id=#{shop}
        <if test="ready">AND
        """ + SHIPPABLE + """
        </if>
        <if test="before != null">
          AND (o.created_at &lt; #{before.createdAt}
            OR (o.created_at=#{before.createdAt} AND o.order_id &lt; #{before.orderId}))
        </if>
        ORDER BY o.created_at DESC,o.order_id DESC
        LIMIT #{size}
        </script>
        """)
    List<Header> headers(long shop, boolean ready, Header before, int size);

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

    String DETAILS = """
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
        """;
    String SORT = " ORDER BY d.created_at DESC,d.order_id DESC,d.product_id";

    // 保留本人查单、商家按单号精查和售后队列。
    @Select(DETAILS + """
        WHERE (d.user_id=#{user} OR d.shop_id=#{shop})
          AND (#{id} IS NULL OR d.order_id=#{id}) AND (#{group} IS NULL OR d.group_id=#{group})
          AND (#{returnsOnly}=0 OR t.return_id IS NOT NULL)
        """ + SORT)
    List<Row> rows(Long user, Long shop, Long id, Long group, boolean returnsOnly);

    // 只展开本页订单，第二次限定店铺。CDATA 保留 MySQL 的 NULL 安全比较运算符。
    @Select("<script><![CDATA[" + DETAILS + """
        ]]>
        WHERE d.shop_id=#{shop} AND d.order_id IN
        <foreach collection="ids" item="id" open="(" separator="," close=")">#{id}</foreach>
        """ + SORT + "</script>")
    List<Row> pageRows(long shop, List<Long> ids);
}
