package cn.edu.shoppinglab.product;

import java.util.List;
import java.util.Optional;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

@Mapper
public interface ProductMapper {
    List<Product> search(@Param("keyword") String keyword, @Param("categoryId") Long categoryId);

    Optional<Product> findById(@Param("productId") long productId);
}
