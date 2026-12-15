package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import org.apache.ibatis.annotations.*;

@Mapper
public interface CheckoutMapper {
    record Offer(BigDecimal unitPrice, int stockQty, int isActive) {}
    record Receipt(long orderId, long productId, int quantity, BigDecimal salePrice, BigDecimal orderAmount) {}

    @Insert("""
        INSERT INTO sales_order(user_id, request_id) VALUES(#{userId}, UUID_TO_BIN(#{token}))
        ON DUPLICATE KEY UPDATE order_id = LAST_INSERT_ID(order_id)
        """)
    void reserve(long userId, String token);

    @Select("SELECT LAST_INSERT_ID()")
    long reservedId();

    @Select("""
        SELECT order_id, product_id, quantity, sale_price, quantity * sale_price AS order_amount
        FROM order_item WHERE order_id = #{id}
        """)
    Receipt receipt(long id);

    @Select("SELECT unit_price, stock_qty, is_active FROM product WHERE product_id = #{id} FOR UPDATE")
    Offer lockProduct(long id);

    @Update("UPDATE product SET stock_qty = stock_qty - #{quantity} WHERE product_id = #{id}")
    void deduct(long id, int quantity);

    @Insert("""
        INSERT INTO order_item(order_id, product_id, quantity, sale_price)
        VALUES(#{orderId}, #{productId}, #{quantity}, #{price})
        """)
    void addItem(long orderId, long productId, int quantity, BigDecimal price);
}
