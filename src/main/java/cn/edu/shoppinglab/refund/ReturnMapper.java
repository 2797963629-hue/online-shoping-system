package cn.edu.shoppinglab.refund;

import java.math.BigDecimal;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ReturnMapper {
    record Request(long returnId, String status, String reason, BigDecimal refundAmount,
                   String returnAddress, String rejectionReason, String carrier, String trackingNo,
                   String inspectionNote, java.time.LocalDateTime receivedAt) {}

    @Select("SELECT reason FROM order_return WHERE order_id=#{id} AND request_id=UUID_TO_BIN(#{key})")
    String previous(long id, String key);

    @Select("""
        SELECT return_id,status,reason,refund_amount,return_address,rejection_reason,carrier,tracking_no,inspection_note,received_at
        FROM order_return WHERE order_id=#{order} AND return_id=#{id} FOR UPDATE
        """)
    Request lock(long order, long id);

    @Select("SELECT status FROM order_return WHERE active_order=#{order}")
    String active(long order);

    @Insert("""
        INSERT INTO order_return(order_id,request_id,reason,refund_amount)
        SELECT i.order_id,UUID_TO_BIN(#{key}),#{reason},SUM(i.quantity*i.sale_price)
        FROM order_item i JOIN shipment s ON s.order_id=i.order_id
        JOIN sales_order o ON o.order_id=i.order_id JOIN payment_record p ON p.group_id=o.group_id
        WHERE i.order_id=#{id} GROUP BY i.order_id
        """)
    int apply(long id, String key, String reason);

    @Update("""
        UPDATE order_return SET status='WITHDRAWN',withdrawn_at=CURRENT_TIMESTAMP(6)
        WHERE return_id=#{id} AND status IN ('REQUESTED','WAIT_ADDRESS','AWAITING_RETURN')
          AND (deadline_at IS NULL OR deadline_at>NOW(6))
        """)
    int withdraw(long id);

    @Update("""
        UPDATE order_return SET status=#{status},reviewed_by=#{owner},reviewed_at=CURRENT_TIMESTAMP(6),
            return_address=#{address},rejection_reason=#{rejection},
            deadline_at=IF(#{address} IS NULL,NULL,NOW(6)+INTERVAL 7 DAY)
        WHERE return_id=#{id} AND status='REQUESTED'
        """)
    int review(long id, long owner, String status, String address, String rejection);

    @Update("""
        UPDATE order_return SET status=IF(#{address} IS NULL,'WAIT_ADDRESS','AWAITING_RETURN'),
            return_address=#{address},rejection_reason=NULL,
            deadline_at=IF(#{address} IS NULL,NOW(6)+INTERVAL 24 HOUR,NOW(6)+INTERVAL 7 DAY)
        WHERE return_id=#{id} AND status='REJECTED'
        """)
    int reopen(long id, String address);

    @Update("""
        UPDATE order_return SET status='IN_TRANSIT',carrier=#{carrier},tracking_no=#{number},sent_at=CURRENT_TIMESTAMP(6),deadline_at=NULL
        WHERE return_id=#{id} AND status='AWAITING_RETURN' AND deadline_at>NOW(6)
        """)
    int send(long id, String carrier, String number);

    @Update("""
        UPDATE order_return SET status='RECEIVED',received_at=NOW(6),deadline_at=NOW(6)+INTERVAL 48 HOUR
        WHERE return_id=#{id} AND status='IN_TRANSIT'
        """)
    int receive(long id);

    @Update("""
        UPDATE order_return SET status=#{status},inspected_by=#{owner},inspected_at=CURRENT_TIMESTAMP(6),
            inspection_note=#{note} WHERE return_id=#{id} AND status='RECEIVED' AND deadline_at>NOW(6)
        """)
    int inspect(long id, long owner, String status, String note);

    // 一个结算组只付款一次，按全部店铺的原始成交行复算，防止异常实付记录触发退款。
    @Select("""
        SELECT EXISTS(
            SELECT 1 FROM sales_order target JOIN checkout_group g ON g.group_id=target.group_id
            LEFT JOIN payment_record p ON p.group_id=g.group_id
            WHERE target.order_id=#{order} AND (
                g.pay_status='LEGACY' OR (g.pay_status='PAID' AND p.paid_amount=(
                    SELECT SUM(i.quantity*i.sale_price) FROM sales_order o
                    JOIN order_item i ON i.order_id=o.order_id WHERE o.group_id=g.group_id
                ))
            )
        )
        """)
    boolean paidInFull(long order);

    record Item(long productId, int quantity, BigDecimal salePrice) {}

    @Select("SELECT product_id,quantity,sale_price FROM order_item WHERE order_id=#{order} ORDER BY product_id FOR UPDATE")
    List<Item> lockItems(long order);
}
