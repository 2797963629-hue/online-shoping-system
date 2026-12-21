package cn.edu.shoppinglab.events;

import java.util.Set;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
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

    // 库存事务已经锁住商品。提交前一次核实整批可见性，店铺状态也保持到提交。
    @Select("""
        <script>
        SELECT p.product_id FROM product p JOIN shop s ON s.shop_id=p.shop_id
        WHERE p.is_active=1 AND p.blocked=0 AND s.enabled=1 AND p.product_id IN
        <foreach collection="ids" item="id" open="(" separator="," close=")">#{id}</foreach>
        FOR SHARE OF s
        </script>
        """)
    Set<Long> visibleStock(@Param("ids") Set<Long> ids);
}
