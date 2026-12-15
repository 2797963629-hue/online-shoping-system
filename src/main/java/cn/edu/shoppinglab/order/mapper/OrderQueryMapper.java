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
               String refundStatus, String refundReason, String rejectionReason, BigDecimal refundAmount,
               String payStatus, String orderStatus, Long deadlineMs, LocalDateTime paidAt,
               String trackingNo, LocalDateTime shippedAt) {}

    // 仅允许本人或本店查询。一次读取所有明细，按子订单聚合，避免金额和退款重复。
    @Select("""
        SELECT d.group_id,d.source,d.order_id,d.created_at,u.login_name,d.shop_id,d.shop_name,
               d.recipient,d.phone,d.location,d.product_id,d.product_name,d.name_source,d.quantity,d.sale_price,
               r.status AS refund_status,r.reason AS refund_reason,r.rejection_reason,r.refund_amount,
               g.pay_status,o.order_status,CAST(UNIX_TIMESTAMP(g.expires_at)*1000 AS UNSIGNED) AS deadline_ms,
               p.paid_at,s.tracking_no,s.shipped_at
        FROM v_order_detail d JOIN user_account u ON u.user_id=d.user_id
        JOIN sales_order o ON o.order_id=d.order_id JOIN checkout_group g ON g.group_id=d.group_id
        LEFT JOIN payment_record p ON p.group_id=d.group_id LEFT JOIN shipment s ON s.order_id=d.order_id
        LEFT JOIN order_refund r ON r.order_id=d.order_id
        WHERE (d.user_id=#{user} OR d.shop_id=#{shop})
          AND (#{id} IS NULL OR d.order_id=#{id}) AND (#{group} IS NULL OR d.group_id=#{group})
        ORDER BY d.created_at DESC,d.order_id DESC,d.product_id
        """)
    List<Row> rows(Long user, Long shop, Long id, Long group);
}
