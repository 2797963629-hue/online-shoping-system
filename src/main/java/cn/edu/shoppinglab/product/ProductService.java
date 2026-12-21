package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import cn.edu.shoppinglab.common.exception.BusinessException;
import java.util.List;
import java.util.Optional;

import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ProductService {
    private final ProductMapper products;
    private final CatalogCache cache;
    private final TransactionTemplate snapshot;

    public ProductService(ProductMapper products, CatalogCache cache, PlatformTransactionManager transactions) {
        this.products = products;
        this.cache = cache;
        snapshot = new TransactionTemplate(transactions);
        snapshot.setReadOnly(true);
        snapshot.setIsolationLevel(TransactionDefinition.ISOLATION_REPEATABLE_READ);
    }

    @Transactional(readOnly = true)
    public List<Product> search(String keyword, Long categoryId) {
        return products.search(new ProductMapper.Filter(keyword, categoryId, false));
    }

    public record Page(List<Product> items, long total, int page, int pageSize) {
        public Page { items = List.copyOf(items); }
    }

    public Page page(String keyword, String categoryId, String inStock, String sort, String page, String pageSize) {
        return page(keyword, categoryId, inStock, sort, page, pageSize, null);
    }

    static Long parseShopId(String value) {
        return value == null ? null : positive(value, 4294967295L, "店铺编号");
    }

    public Page page(String keyword, String categoryId, String inStock, String sort, String page, String pageSize,
                     Long shopId) {
        int number = page == null ? 1 : (int) positive(page, Integer.MAX_VALUE, "页码");
        int size = pageSize == null ? 24 : (int) positive(pageSize, 100, "每页商品数");
        Long category = categoryId == null ? null : positive(categoryId, 4294967295L, "分类编号");
        if (inStock != null && !"0".equals(inStock) && !"1".equals(inStock))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "库存筛选只支持 0 或 1。");
        if (sort == null) sort = "stock";
        if (!"stock".equals(sort) && !"low".equals(sort) && !"high".equals(sort))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "不支持该商品排序方式。");

        var filter = new ProductMapper.Filter(keyword, category, "1".equals(inStock), shopId);
        var key = new CatalogCache.PageKey(filter, sort, number, size);
        return cache.page(key, () -> snapshot.execute(status -> queryPage(key)));
    }

    // 仅在缓存未命中时获取连接。总数和当页结果必须来自同一快照。
    private Page queryPage(CatalogCache.PageKey key) {
        int number = key.page(), size = key.size();
        var filter = key.filter();
        if (number == 1) {
            var items = List.copyOf(products.page(filter, key.sort(), size, 0));
            long total = items.size() < size ? items.size() : products.count(filter);
            return new Page(items, total, number, size);
        }
        long offset = (number - 1L) * size;
        long total = products.count(filter);
        List<Product> items = offset >= total ? List.of() : List.copyOf(products.page(filter, key.sort(), size, offset));
        return new Page(items, total, number, size);
    }

    private static long positive(String value, long max, String label) {
        long number = value.matches("[0-9]{1,10}") ? Long.parseLong(value) : 0;
        if (number < 1 || number > max)
            throw new BusinessException(HttpStatus.BAD_REQUEST, label + "应为 1 至 " + max + " 的整数。");
        return number;
    }

    public List<Category> categories() {
        return categories(null);
    }

    public List<Category> categories(Long shopId) {
        return cache.categories(shopId, () -> List.copyOf(
                shopId == null ? products.categories() : products.shopCategories(shopId)));
    }

    public Optional<Product> findById(long productId) {
        return cache.detail(productId, () -> products.findById(productId));
    }
}
