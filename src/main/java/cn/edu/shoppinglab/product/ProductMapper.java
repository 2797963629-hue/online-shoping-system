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

    record Filter(String keyword, Long categoryId, boolean inStock) {
        public Filter {
            keyword = keyword == null ? null : keyword.strip();
        }
    }

    List<Product> search(@Param("filter") Filter filter);

    long count(@Param("filter") Filter filter);

    List<Product> page(@Param("filter") Filter filter, @Param("sort") String sort,
                       @Param("size") int size, @Param("offset") long offset);

    List<Category> categories();

    Optional<Product> findById(@Param("productId") long productId);
}
