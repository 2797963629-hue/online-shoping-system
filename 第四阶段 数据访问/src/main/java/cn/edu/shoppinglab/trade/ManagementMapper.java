package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ManagementMapper {
    record Category(long categoryId, String categoryName) {}
    record Item(long productId, String productName, long categoryId, BigDecimal unitPrice, int stockQty, int isActive, int blocked) {}
    record Sale(long orderId, String loginName, LocalDateTime createdAt, String productName,
                int quantity, BigDecimal orderAmount, String refundStatus) {}

    @Select("""
        SELECT d.order_id,u.login_name,d.created_at,d.product_name,d.quantity,d.order_amount,r.status AS refund_status
        FROM v_order_detail d JOIN user_account u ON u.user_id=d.user_id
        LEFT JOIN order_refund r ON r.order_id=d.order_id
        WHERE d.shop_id=#{shopId} AND (#{orderId} IS NULL OR d.order_id=#{orderId})
        ORDER BY d.created_at DESC,d.order_id DESC
        """)
    List<Sale> sales(long shopId, Long orderId);

    @Select("SELECT category_id, category_name FROM category ORDER BY category_id")
    List<Category> categories();

    @Select("SELECT product_id, product_name, category_id, unit_price, stock_qty, is_active, blocked FROM product WHERE shop_id=#{shopId} ORDER BY product_id")
    List<Item> products(long shopId);

    @Insert("INSERT INTO category(category_name) VALUES(#{name})")
    void addCategory(String name);

    @Insert("""
        INSERT INTO product(shop_id, product_name, category_id, unit_price, stock_qty, is_active)
        VALUES(#{shopId}, #{name}, #{category}, #{price}, 0, 0)
        """)
    void add(long shopId, String name, long category, BigDecimal price);

    @Update("UPDATE product SET product_name=#{name}, category_id=#{category}, unit_price=#{price} WHERE shop_id=#{shopId} AND product_id=#{id}")
    int edit(long shopId, long id, String name, long category, BigDecimal price);

    @Update("UPDATE product SET is_active=#{active} WHERE shop_id=#{shopId} AND product_id=#{id}")
    int publish(long shopId, long id, boolean active);

    @Update("""
        UPDATE product SET stock_qty = stock_qty + #{delta}
        WHERE shop_id=#{shopId} AND product_id = #{id} AND stock_qty + #{delta} BETWEEN 0 AND 2147483647
        """)
    int adjustStock(long shopId, long id, int delta);

    @Select("SELECT EXISTS(SELECT 1 FROM product WHERE shop_id=#{shopId} AND product_id=#{id})")
    boolean exists(long shopId, long id);
}
