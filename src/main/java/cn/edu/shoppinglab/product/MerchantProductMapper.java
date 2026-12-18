package cn.edu.shoppinglab.product;

import java.math.BigDecimal;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface MerchantProductMapper {
    record Item(long productId, String productName, long categoryId, BigDecimal unitPrice, int stockQty, int isActive, int blocked,
                long editVersion, boolean hasImage, ProductStatus status, String blockReason,
                String description, String specifications) {}

    String ITEMS = """
        SELECT p.product_id,p.product_name,p.category_id,p.unit_price,p.stock_qty,p.is_active,p.blocked,p.edit_version,
               p.image_data IS NOT NULL AS has_image,
        """ + ProductStatus.EXPRESSION + """
               AS status,IF(p.blocked=1,(
                   SELECT IF(action_type='PRODUCT_BLOCK',reason,NULL) FROM admin_action_log
                   WHERE product_id=p.product_id ORDER BY log_id DESC LIMIT 1),NULL) AS block_reason,
               p.description,p.specifications
        """;
    String FROM_SHOP = " FROM product p JOIN shop s ON s.shop_id=p.shop_id ";

    @Select(ITEMS + FROM_SHOP + "WHERE p.shop_id=#{shopId} ORDER BY p.product_id")
    List<Item> products(long shopId);

    record Filter(long shopId, String keyword, ProductStatus status) {}

    String FILTER = """
        WHERE p.shop_id=#{filter.shopId}
        <if test="filter.keyword != ''">
            AND (LOCATE(#{filter.keyword},p.product_name)>0 OR CAST(p.product_id AS CHAR)=#{filter.keyword})
        </if>
        <if test="filter.status != null">
            AND
        """ + ProductStatus.EXPRESSION + """
            =#{filter.status}
        </if>
        """;

    @Select("<script>SELECT COUNT(*)" + FROM_SHOP + FILTER + "</script>")
    long count(@Param("filter") Filter filter);

    @Select("<script>" + ITEMS + FROM_SHOP + FILTER + "ORDER BY p.product_id LIMIT #{size} OFFSET #{offset}</script>")
    List<Item> page(Filter filter, int size, long offset);

    @Select("""
        SELECT IF(action_type='SHOP_PAUSE',reason,NULL) FROM admin_action_log
        WHERE shop_id=#{shopId} AND product_id IS NULL ORDER BY log_id DESC LIMIT 1
        """)
    String pauseReason(long shopId);

    @Insert("""
        INSERT INTO product(shop_id, product_name, category_id, unit_price, stock_qty, is_active, image_data,
                            description, specifications)
        VALUES(#{shopId}, #{name}, #{category}, #{price}, 0, 0, #{image}, #{description}, #{specifications})
        """)
    void add(long shopId, String name, long category, BigDecimal price, byte[] image,
             String description, String specifications);

    @Update("""
        UPDATE product SET product_name=#{name}, category_id=#{category}, unit_price=#{price},
               description=COALESCE(#{description},description), specifications=COALESCE(#{specifications},specifications),
               image_data=IF(#{replaceImage}, #{image}, image_data), edit_version=edit_version+1
        WHERE shop_id=#{shopId} AND product_id=#{id} AND edit_version=#{version}
        """)
    int edit(long shopId, long id, String name, long category, BigDecimal price,
             long version, boolean replaceImage, byte[] image, String description, String specifications);

    @Update("UPDATE product SET is_active=#{active} WHERE shop_id=#{shopId} AND product_id=#{id} AND is_active<>#{active}")
    int publish(long shopId, long id, boolean active);

    @Select("SELECT image_data FROM product WHERE shop_id=#{shop} AND product_id=#{id}")
    ProductImage image(long shop, long id);

    @Select("SELECT EXISTS(SELECT 1 FROM product WHERE shop_id=#{shopId} AND product_id=#{id})")
    boolean exists(long shopId, long id);
}
