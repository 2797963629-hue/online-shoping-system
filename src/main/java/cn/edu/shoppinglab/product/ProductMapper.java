package cn.edu.shoppinglab.product;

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

    List<Product> search(@Param("keyword") String keyword, @Param("categoryId") Long categoryId);

    Optional<Product> findById(@Param("productId") long productId);
}
