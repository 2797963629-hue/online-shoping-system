package cn.edu.shoppinglab.payment;

import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface PaymentMapper {
    int OVERDUE_BATCH_SIZE = 100;

    record OrderState(long orderId, String orderStatus) {}
    record Release(long shopId, long productId, long orderId, int quantity) {}

    @Select("""
        SELECT group_id FROM checkout_group
        WHERE pay_status='UNPAID' AND expires_at<=CURRENT_TIMESTAMP(6)
        ORDER BY expires_at,group_id
        """ + "LIMIT " + OVERDUE_BATCH_SIZE)
    List<Long> overdue();

    @Select("""
        SELECT pay_status FROM checkout_group
        WHERE group_id=#{id} AND (#{user} IS NULL OR user_id=#{user}) FOR UPDATE
        """)
    String lockGroup(long id, Long user);

    // 在获得行锁之后再取数据库时间，避免排队期间越过截止点仍能付款。
    @Update("""
        UPDATE checkout_group
        SET pay_status=CASE WHEN expires_at<=CURRENT_TIMESTAMP(6) THEN 'EXPIRED' ELSE #{action} END
        WHERE group_id=#{id} AND pay_status='UNPAID'
          AND (#{action}<>'EXPIRED' OR expires_at<=CURRENT_TIMESTAMP(6))
        """)
    int decide(long id, String action);

    @Insert("""
        INSERT INTO payment_record(group_id,paid_amount)
        SELECT o.group_id,SUM(i.quantity*i.sale_price)
        FROM sales_order o JOIN order_item i ON i.order_id=o.order_id
        WHERE o.group_id=#{id} GROUP BY o.group_id
        """)
    int paid(long id);

    @Select("""
        SELECT order_id,order_status FROM sales_order WHERE group_id=#{id} ORDER BY order_id FOR UPDATE
        """)
    List<OrderState> children(long id);

    @Select("""
        SELECT o.shop_id,i.product_id,i.order_id,i.quantity FROM sales_order o
        JOIN order_item i ON i.order_id=o.order_id WHERE o.group_id=#{id} ORDER BY i.product_id
        """)
    List<Release> releases(long id);
}
