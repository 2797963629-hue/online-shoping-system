package cn.edu.shoppinglab.category;

import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface CategoryMapper {
    record Category(long categoryId, String categoryName) {}

    @Select("SELECT category_id, category_name FROM category ORDER BY category_id")
    List<Category> categories();

    @Insert("INSERT INTO category(category_name) VALUES(#{name})")
    void addCategory(String name);
}
