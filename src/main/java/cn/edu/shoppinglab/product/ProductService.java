package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import cn.edu.shoppinglab.common.exception.BusinessException;
import java.util.List;
import java.util.Optional;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly = true)
public class ProductService {
    private final ProductMapper products;

    public ProductService(ProductMapper products) {
        this.products = products;
    }

    public List<Product> search(String keyword, Long categoryId) {
        return products.search(new ProductMapper.Filter(keyword, categoryId, false));
    }

    public record Page(List<Product> items, long total, int page, int pageSize) {}

    // 总数和当页商品共用快照，避免两次查询之间发生上下架或库存变动。
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public Page page(String keyword, String categoryId, String inStock, String sort, String page, String pageSize) {
        int number = page == null ? 1 : (int) positive(page, Integer.MAX_VALUE, "页码");
        int size = pageSize == null ? 24 : (int) positive(pageSize, 100, "每页商品数");
        Long category = categoryId == null ? null : positive(categoryId, 4294967295L, "分类编号");
        if (inStock != null && !"0".equals(inStock) && !"1".equals(inStock))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "库存筛选只支持 0 或 1。");
        if (sort == null) sort = "stock";
        if (!"stock".equals(sort) && !"low".equals(sort) && !"high".equals(sort))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "不支持该商品排序方式。");

        var filter = new ProductMapper.Filter(keyword, category, "1".equals(inStock));
        long offset = (number - 1L) * size;
        long total = products.count(filter);
        List<Product> items = offset >= total ? List.of() : products.page(filter, sort, size, offset);
        return new Page(items, total, number, size);
    }

    private static long positive(String value, long max, String label) {
        long number = value.matches("[0-9]{1,10}") ? Long.parseLong(value) : 0;
        if (number < 1 || number > max)
            throw new BusinessException(HttpStatus.BAD_REQUEST, label + "应为 1 至 " + max + " 的整数。");
        return number;
    }

    public List<Category> categories() {
        return products.categories();
    }

    public Optional<Product> findById(long productId) {
        return products.findById(productId);
    }
}
