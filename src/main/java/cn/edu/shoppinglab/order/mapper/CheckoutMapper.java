package cn.edu.shoppinglab.order.mapper;

import cn.edu.shoppinglab.address.AddressMapper;
import cn.edu.shoppinglab.order.dto.CheckoutLine;
import java.math.BigDecimal;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface CheckoutMapper {
    record Offer(long productId, String productName, BigDecimal unitPrice, int stockQty, int isActive,
                 int blocked, int enabled, long ownerId, long shopId, String shopName) {}
    record Group(long groupId, String source, Long addressId, Long revision, boolean hasOrders) {}

    // 并发重试在唯一键处等待。首笔事务失败则等待者可以重新创建结算组。
    @Insert("""
        INSERT INTO checkout_group(user_id,request_id,source,address_id,revision,pay_status,expires_at)
        VALUES(#{user},UUID_TO_BIN(#{token}),#{source},#{address},#{revision},'UNPAID',CURRENT_TIMESTAMP(6)+INTERVAL 15 MINUTE)
        ON DUPLICATE KEY UPDATE group_id=group_id
        """)
    void reserve(long user, String token, String source, Long address, Long revision);

    // 复用 uq_group_shop 的 group_id 前缀。新结算组不必先关联订单明细、退款、物流等表。
    @Select("""
        SELECT g.group_id,g.source,g.address_id,g.revision,
               EXISTS(SELECT 1 FROM sales_order o WHERE o.group_id=g.group_id) AS has_orders
        FROM checkout_group g WHERE g.user_id=#{user} AND g.request_id=UUID_TO_BIN(#{token})
        """)
    Group find(long user, String token);

    // 普通读仅识别可以直接拒绝的缺货请求，其他情况交给锁定读判定。
    @Select("""
        SELECT p.product_name FROM product p JOIN shop s ON s.shop_id=p.shop_id
        WHERE p.product_id=#{id} AND p.is_active=1 AND p.blocked=0 AND s.enabled=1
          AND s.owner_id<>#{user} AND p.unit_price=#{price} AND p.stock_qty<#{quantity}
        """)
    String shortageName(long user, long id, BigDecimal price, int quantity);

    @Update("""
        UPDATE checkout_group SET recipient=#{address.recipient},phone=#{address.phone},location=#{address.location}
        WHERE group_id=#{group}
        """)
    void shipTo(long group, AddressMapper.Address address);

    @Select("""
        SELECT p.product_id,p.product_name,p.unit_price,p.stock_qty,p.is_active,p.blocked,
               s.enabled,s.owner_id,s.shop_id,s.shop_name
        FROM product p JOIN shop s ON s.shop_id=p.shop_id
        WHERE p.product_id=#{id} FOR UPDATE OF p FOR SHARE OF s
        """)
    Offer lockProduct(long id);

    @Insert("""
        INSERT INTO sales_order(user_id,request_id,group_id,shop_id,shop_name,created_at,order_status)
        SELECT user_id,request_id,group_id,#{shop},#{name},created_at,'UNPAID'
        FROM checkout_group WHERE group_id=#{group}
        """)
    void addOrder(long group, long shop, String name);

    @Select("SELECT LAST_INSERT_ID()")
    long orderId();

    @Insert("""
        <script>
        INSERT INTO order_item(order_id,product_id,quantity,sale_price,product_name)
        VALUES
        <foreach collection="lines" item="line" separator=",">
            (#{line.orderId},#{line.productId},#{line.quantity},#{line.unitPrice},#{line.productName})
        </foreach>
        </script>
        """)
    int addItems(@Param("lines") List<CheckoutLine> lines);
}
