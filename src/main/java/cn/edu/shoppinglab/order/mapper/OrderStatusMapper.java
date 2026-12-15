package cn.edu.shoppinglab.order.mapper;

import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface OrderStatusMapper {
    record Event(String fromStatus, String toStatus, LocalDateTime createdAt) {}

    @Select("""
        SELECT order_status FROM sales_order
        WHERE order_id=#{id} AND (user_id=#{user} OR shop_id=#{shop}) FOR UPDATE
        """)
    String lockOrder(long id, Long user, Long shop);

    @Update("UPDATE sales_order SET order_status=#{next} WHERE order_id=#{id} AND order_status=#{prior}")
    int transition(long id, String prior, String next);

    @Insert("INSERT INTO order_status_log(order_id,actor_id,from_status,to_status) VALUES(#{id},#{actor},#{prior},#{next})")
    void log(long id, Long actor, String prior, String next);

    @Select("""
        SELECT l.from_status,l.to_status,l.created_at FROM order_status_log l
        JOIN sales_order o ON l.order_id=o.order_id
        WHERE l.order_id=#{id} AND (o.user_id=#{user} OR o.shop_id=#{shop}) ORDER BY l.event_id
        """)
    List<Event> events(long id, Long user, Long shop);
}
