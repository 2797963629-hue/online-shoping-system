package cn.edu.shoppinglab.trade;

import java.util.List;
import java.math.BigDecimal;
import org.apache.ibatis.annotations.*;

@Mapper
public interface BasketMapper {
    record Address(long addressId, String recipient, String phone, String location, long revision) {}
    record Item(long productId, String productName, long shopId, String shopName, BigDecimal unitPrice,
                int quantity, int stockQty, boolean available, boolean hasImage, long editVersion) {}

    @Select("""
        SELECT address_id,recipient,phone,location,revision FROM user_address
        WHERE user_id=#{user} ORDER BY address_id DESC
        """)
    List<Address> addresses(long user);

    @Select("""
        SELECT address_id,recipient,phone,location,revision FROM user_address
        WHERE user_id=#{user} AND address_id=#{id} FOR SHARE
        """)
    Address lockAddress(long user, long id);

    @Insert("""
        INSERT INTO user_address(user_id,recipient,phone,location) VALUES(#{user},#{name},#{phone},#{location})
        """)
    void addAddress(long user, String name, String phone, String location);

    @Update("""
        UPDATE user_address SET recipient=#{name},phone=#{phone},location=#{location},revision=revision+1
        WHERE user_id=#{user} AND address_id=#{id} AND revision=#{revision}
        """)
    int editAddress(long user, long id, long revision, String name, String phone, String location);

    @Delete("DELETE FROM user_address WHERE user_id=#{user} AND address_id=#{id} AND revision=#{revision}")
    int deleteAddress(long user, long id, long revision);

    @Select("""
        SELECT p.product_id,p.product_name,s.shop_id,s.shop_name,p.unit_price,c.quantity,p.stock_qty,
               (p.is_active=1 AND p.blocked=0 AND s.enabled=1 AND s.owner_id<>c.user_id) AS available,
               p.image_data IS NOT NULL AS has_image,p.edit_version
        FROM cart_item c JOIN product p ON p.product_id=c.product_id JOIN shop s ON s.shop_id=p.shop_id
        WHERE c.user_id=#{user} ORDER BY s.shop_id,p.product_id
        """)
    List<Item> cart(long user);

    @Select("""
        SELECT EXISTS(SELECT 1 FROM v_active_product p JOIN shop s ON s.shop_id=p.shop_id
                      WHERE p.product_id=#{product} AND s.owner_id<>#{user})
        """)
    boolean canAdd(long user, long product);

    @Insert("""
        INSERT INTO cart_item(user_id,product_id,quantity) VALUES(#{user},#{product},#{qty})
        ON DUPLICATE KEY UPDATE quantity=quantity+#{qty}
        """)
    void add(long user, long product, int qty);

    @Select("SELECT quantity FROM cart_item WHERE user_id=#{user} AND product_id=#{product} FOR UPDATE")
    Integer lockItem(long user, long product);

    @Update("UPDATE cart_item SET quantity=#{qty} WHERE user_id=#{user} AND product_id=#{product} AND quantity=#{old}")
    int set(long user, long product, int qty, int old);

    @Delete("DELETE FROM cart_item WHERE user_id=#{user} AND product_id=#{product} AND quantity=#{qty}")
    int remove(long user, long product, int qty);
}
