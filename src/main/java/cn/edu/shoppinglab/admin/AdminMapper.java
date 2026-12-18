package cn.edu.shoppinglab.admin;

import cn.edu.shoppinglab.product.ProductImage;
import cn.edu.shoppinglab.product.ProductStatus;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface AdminMapper {
    record Store(long shopId, long ownerId, String shopName, String introduction, int enabled, String loginName,
                 LocalDateTime createdAt, long productCount, long visibleCount, long blockedCount,
                 long lastLogId, String pauseReason) {}

    @Select("""
        SELECT s.shop_id,s.owner_id,s.shop_name,s.introduction,s.enabled,u.login_name,s.created_at,
               COALESCE(t.total,0) AS product_count,IF(s.enabled=1,COALESCE(t.visible,0),0) AS visible_count,
               COALESCE(t.blocked,0) AS blocked_count,COALESCE(l.log_id,0) AS last_log_id,
               IF(s.enabled=0 AND l.action_type='SHOP_PAUSE',l.reason,NULL) AS pause_reason
        FROM shop s JOIN user_account u ON u.user_id=s.owner_id
        LEFT JOIN (SELECT shop_id,COUNT(*) AS total,SUM(is_active=1 AND blocked=0) AS visible,
                          SUM(blocked) AS blocked FROM product GROUP BY shop_id) t ON t.shop_id=s.shop_id
        LEFT JOIN admin_action_log l ON l.log_id=(
            SELECT log_id FROM admin_action_log WHERE shop_id=s.shop_id AND product_id IS NULL
            ORDER BY log_id DESC LIMIT 1)
        ORDER BY s.shop_id
        """)
    List<Store> stores();

    record Filter(String keyword, Long shopId, Long categoryId, ProductStatus status) {}
    record Listing(long productId, String productName, long shopId, String shopName, int enabled,
                   long categoryId, String categoryName, BigDecimal unitPrice, int stockQty, int isActive,
                   int blocked, ProductStatus status, boolean hasImage, long lastLogId, String blockReason,
                   String description, String specifications) {}

    String PRODUCT_FILTER = """
        <where>
            <if test="filter.shopId != null">AND p.shop_id=#{filter.shopId}</if>
            <if test="filter.categoryId != null">AND p.category_id=#{filter.categoryId}</if>
            <if test="filter.keyword != ''">
                AND (LOCATE(#{filter.keyword},p.product_name)>0 OR CAST(p.product_id AS CHAR)=#{filter.keyword})
            </if>
            <if test="filter.status != null">AND
        """ + ProductStatus.EXPRESSION + """
                =#{filter.status}
            </if>
        </where>
        """;

    @Select("<script>SELECT COUNT(*) FROM product p JOIN shop s ON p.shop_id=s.shop_id "
            + PRODUCT_FILTER + "</script>")
    long countProducts(@Param("filter") Filter filter);

    @Select("""
        <script>
        SELECT p.product_id,p.product_name,p.shop_id,s.shop_name,s.enabled,p.category_id,c.category_name,
               p.unit_price,p.stock_qty,p.is_active,p.blocked,
        """ + ProductStatus.EXPRESSION + """
               AS status,p.image_data IS NOT NULL AS has_image,COALESCE(l.log_id,0) AS last_log_id,
               IF(p.blocked=1 AND l.action_type='PRODUCT_BLOCK',l.reason,NULL) AS block_reason,
               p.description,p.specifications
        FROM product p JOIN shop s ON p.shop_id=s.shop_id JOIN category c ON c.category_id=p.category_id
        LEFT JOIN admin_action_log l ON l.log_id=(
            SELECT log_id FROM admin_action_log WHERE product_id=p.product_id ORDER BY log_id DESC LIMIT 1)
        """ + PRODUCT_FILTER + """
        ORDER BY p.product_id LIMIT #{size} OFFSET #{offset}
        </script>
        """)
    List<Listing> products(Filter filter, int size, long offset);

    @Select("SELECT image_data FROM product WHERE product_id=#{id}")
    ProductImage image(long id);

    record Target(long shopId, String name, int flag) {}

    @Select("SELECT shop_id,shop_name AS name,enabled AS flag FROM shop WHERE shop_id=#{id} FOR UPDATE")
    Target lockShop(long id);

    @Select("SELECT shop_id,product_name AS name,blocked AS flag FROM product WHERE product_id=#{id} FOR UPDATE")
    Target lockProduct(long id);

    @Update("UPDATE product SET blocked=#{blocked} WHERE product_id=#{id}")
    int moderate(long id, boolean blocked);

    @Update("UPDATE shop SET enabled=#{enabled} WHERE shop_id=#{id}")
    int enable(long id, boolean enabled);

    @Select("SELECT LAST_INSERT_ID()")
    long createdId();
}
