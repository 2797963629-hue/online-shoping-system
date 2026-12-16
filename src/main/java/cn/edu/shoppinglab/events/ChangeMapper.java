package cn.edu.shoppinglab.events;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface ChangeMapper {
    record Parties(long userId, long shopId) {}

    @Select("SELECT user_id,shop_id FROM sales_order WHERE order_id=#{order}")
    Parties parties(long order);

    @Select("SELECT owner_id FROM shop WHERE shop_id=#{shop}")
    long owner(long shop);

    @Select("SELECT EXISTS(SELECT 1 FROM product WHERE shop_id=#{shop} AND is_active=1 AND blocked=0)")
    boolean listed(long shop);

    // 上下架或监管切换时，变更前后任一侧对顾客可见才更新公开目录。
    @Select("""
        SELECT EXISTS(SELECT 1 FROM product p JOIN shop s ON s.shop_id=p.shop_id
          WHERE p.product_id=#{product} AND s.enabled=1
            AND (p.is_active=1 OR #{visibilityChanged}) AND (p.blocked=0 OR #{moderationChanged}))
        """)
    boolean publicProduct(long product, boolean visibilityChanged, boolean moderationChanged);
}
