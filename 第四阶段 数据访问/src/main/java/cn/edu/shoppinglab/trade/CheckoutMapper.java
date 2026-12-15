package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import org.apache.ibatis.annotations.*;

@Mapper
public interface CheckoutMapper {
    record Offer(BigDecimal unitPrice, int stockQty, int isActive, int blocked, int enabled, long ownerId) {}
    record Receipt(long orderId, long productId, int quantity, BigDecimal salePrice, BigDecimal orderAmount) {}

    @Insert("""
        INSERT INTO sales_order(user_id, request_id, shop_id) VALUES(#{userId}, UUID_TO_BIN(#{token}), #{shopId})
        ON DUPLICATE KEY UPDATE order_id = LAST_INSERT_ID(order_id)
        """)
    void reserve(long userId, String token, long shopId);

    @Select("SELECT shop_id FROM product WHERE product_id=#{id}")
    Long shopId(long id);

    @Select("SELECT LAST_INSERT_ID()")
    long reservedId();

    @Select("""
        SELECT order_id, product_id, quantity, sale_price, quantity * sale_price AS order_amount
        FROM order_item WHERE order_id = #{id}
        """)
    Receipt receipt(long id);

    // The new order already holds a shared foreign-key lock on its shop.
    @Select("""
        SELECT p.unit_price,p.stock_qty,p.is_active,p.blocked,s.enabled,s.owner_id
        FROM product p JOIN shop s ON s.shop_id=p.shop_id
        WHERE p.product_id=#{id} FOR UPDATE OF p FOR SHARE OF s
        """)
    Offer lockProduct(long id);

    @Update("UPDATE product SET stock_qty = stock_qty - #{quantity} WHERE product_id = #{id}")
    void deduct(long id, int quantity);

    @Insert("""
        INSERT INTO order_item(order_id, product_id, quantity, sale_price)
        VALUES(#{orderId}, #{productId}, #{quantity}, #{price})
        """)
    void addItem(long orderId, long productId, int quantity, BigDecimal price);
}
