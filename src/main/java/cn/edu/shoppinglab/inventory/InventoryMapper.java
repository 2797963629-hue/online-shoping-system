package cn.edu.shoppinglab.inventory;

import cn.edu.shoppinglab.order.dto.CheckoutLine;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface InventoryMapper {
    record Adjustment(long productId, int delta, String reason) {}
    record Entry(long logId, long productId, String productName, String changeType, String loginName,
                 int beforeQty, int delta, int afterQty, String reason, Long orderId,
                 String requestId, LocalDateTime createdAt) {}

    @Select("SELECT stock_qty FROM product WHERE shop_id=#{shop} AND product_id=#{id} FOR UPDATE")
    Integer lock(long shop, long id);

    @Select("""
        SELECT COALESCE(SUM(i.quantity),0) FROM order_item i JOIN sales_order o ON o.order_id=i.order_id
        WHERE i.product_id=#{id} AND o.order_status='UNPAID'
        """)
    long reserved(long id);

    @Select("SELECT product_id,delta,reason FROM stock_log WHERE shop_id=#{shop} AND request_id=UUID_TO_BIN(#{key})")
    Adjustment previous(long shop, String key);

    @Update("UPDATE product SET stock_qty=#{after} WHERE shop_id=#{shop} AND product_id=#{id}")
    int update(long shop, long id, int after);

    @Update("""
        UPDATE product SET stock_qty=stock_qty-#{quantity}
        WHERE shop_id=#{shopId} AND product_id=#{productId}
          AND stock_qty=#{beforeQty} AND stock_qty>=#{quantity}
        """)
    int reserve(CheckoutLine line);

    @Insert("""
        <script>
        INSERT INTO stock_log(shop_id,product_id,actor_id,change_type,before_qty,delta,after_qty,reason,order_id)
        VALUES
        <foreach collection="lines" item="line" separator=",">
            (#{line.shopId},#{line.productId},#{actor},'RESERVE',#{line.beforeQty},
             -#{line.quantity},#{line.beforeQty}-#{line.quantity},'下单预占',#{line.orderId})
        </foreach>
        </script>
        """)
    int appendReservations(long actor, List<CheckoutLine> lines);

    @Insert("""
        INSERT INTO stock_log(shop_id,product_id,actor_id,change_type,before_qty,delta,after_qty,reason,order_id,request_id)
        VALUES(#{shop},#{id},#{actor},#{type},#{before},#{delta},#{after},#{reason},#{orderId},UUID_TO_BIN(#{key}))
        """)
    void append(long shop, long id, Long actor, String type, int before, int delta, int after,
                String reason, Long orderId, String key);

    @Select("""
        SELECT l.log_id,l.product_id,p.product_name,l.change_type,u.login_name,l.before_qty,l.delta,l.after_qty,
               l.reason,l.order_id,BIN_TO_UUID(l.request_id) AS request_id,l.created_at
        FROM stock_log l JOIN product p ON p.product_id=l.product_id
        LEFT JOIN user_account u ON u.user_id=l.actor_id
        WHERE l.shop_id=#{shop} AND (#{product} IS NULL OR l.product_id=#{product})
          AND (#{cursor} IS NULL OR l.log_id < #{cursor})
        ORDER BY l.log_id DESC LIMIT 50
        """)
    List<Entry> history(long shop, Long product, Long cursor);
}
