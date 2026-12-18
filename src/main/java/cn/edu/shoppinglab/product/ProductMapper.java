package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.util.List;
import java.util.Optional;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface ProductMapper {
    @Select("""
        SELECT p.image_data FROM product p JOIN v_active_product v ON v.product_id=p.product_id
        WHERE p.product_id=#{id}
        """)
    ProductImage image(long id);

    record PublicShop(long shopId, String shopName, String introduction) {}

    @Select("""
        SELECT s.shop_id,s.shop_name,s.introduction FROM shop s
        WHERE s.shop_id=#{id} AND s.enabled=1
          AND EXISTS (SELECT 1 FROM v_active_product v WHERE v.shop_id=s.shop_id)
        """)
    PublicShop publicShop(long id);

    record Filter(String keyword, Long categoryId, boolean inStock, Long shopId) {
        public Filter(String keyword, Long categoryId, boolean inStock) {
            this(keyword, categoryId, inStock, null);
        }

        public Filter {
            keyword = keyword == null ? null : keyword.strip();
        }
    }

    List<Product> search(@Param("filter") Filter filter);

    long count(@Param("filter") Filter filter);

    List<Product> page(@Param("filter") Filter filter, @Param("sort") String sort,
                       @Param("size") int size, @Param("offset") long offset);

    default List<Category> categories() {
        return shopCategories(null);
    }

    List<Category> shopCategories(@Param("shopId") Long shopId);

    Optional<Product> findById(@Param("productId") long productId);
}
