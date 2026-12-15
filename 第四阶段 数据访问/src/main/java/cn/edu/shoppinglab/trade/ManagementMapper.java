package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ManagementMapper {
    record Category(long categoryId, String categoryName) {}
    record Item(long productId, String productName, long categoryId, BigDecimal unitPrice, int stockQty, int isActive) {}

    @Select("SELECT category_id, category_name FROM category ORDER BY category_id")
    List<Category> categories();

    @Select("SELECT product_id, product_name, category_id, unit_price, stock_qty, is_active FROM product ORDER BY product_id")
    List<Item> products();

    @Insert("INSERT INTO category(category_name) VALUES(#{name})")
    void addCategory(String name);

    @Insert("""
        INSERT INTO product(product_name, category_id, unit_price, stock_qty, is_active)
        VALUES(#{name}, #{category}, #{price}, 0, 0)
        """)
    void add(String name, long category, BigDecimal price);

    @Update("UPDATE product SET product_name=#{name}, category_id=#{category}, unit_price=#{price} WHERE product_id=#{id}")
    int edit(long id, String name, long category, BigDecimal price);

    @Update("UPDATE product SET is_active=#{active} WHERE product_id=#{id}")
    int publish(long id, boolean active);

    @Update("""
        UPDATE product SET stock_qty = stock_qty + #{delta}
        WHERE product_id = #{id} AND stock_qty + #{delta} BETWEEN 0 AND 2147483647
        """)
    int adjustStock(long id, int delta);

    @Select("SELECT EXISTS(SELECT 1 FROM product WHERE product_id=#{id})")
    boolean exists(long id);
}
