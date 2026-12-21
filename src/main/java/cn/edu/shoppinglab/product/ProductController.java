package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
import java.util.List;

import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/products")
public class ProductController {
    private final ProductService products;

    private final ProductMapper mapper;

    public ProductController(ProductService products, ProductMapper mapper) {
        this.mapper = mapper;
        this.products = products;
    }

    @GetMapping
    public List<Product> search(@RequestParam(name="keyword", required=false) String keyword,
                                @RequestParam(name="categoryId", required=false) Long categoryId) {
        return products.search(keyword, categoryId);
    }

    // 目录广播下，浏览器可一次取回当页和同一范围的可见分类。普通翻页保持原响应。
    public record CatalogPage(@JsonUnwrapped ProductService.Page result, List<Category> categories) {
        public CatalogPage { categories = List.copyOf(categories); }
    }

    @GetMapping("/page")
    public ResponseEntity<?> page(
            @RequestParam(required=false) String keyword, @RequestParam(required=false) String categoryId,
            @RequestParam(required=false) String inStock, @RequestParam(required=false) String sort,
            @RequestParam(required=false) String page, @RequestParam(required=false) String pageSize,
            @RequestParam(required=false) String shopId,
            @RequestParam(defaultValue="false") boolean includeCategories) {
        Long shop = ProductService.parseShopId(shopId);
        var result = products.page(keyword, categoryId, inStock, sort, page, pageSize, shop);
        var response = ResponseEntity.ok().cacheControl(CacheControl.noStore());
        if (!includeCategories) return response.body(result);
        return response.body(new CatalogPage(result, products.categories(shop)));
    }

    @GetMapping("/categories")
    public ResponseEntity<List<Category>> categories(@RequestParam(required=false) String shopId) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(products.categories(ProductService.parseShopId(shopId)));
    }

    @GetMapping("/shops/{shopId}")
    public ResponseEntity<ProductMapper.PublicShop> shop(@PathVariable long shopId) {
        var shop = mapper.publicShop(shopId);
        if (shop == null) return ResponseEntity.notFound().cacheControl(CacheControl.noStore()).build();
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(shop);
    }

    @GetMapping("/{productId}/image")
    public ResponseEntity<byte[]> image(@PathVariable("productId") long productId) {
        return ProductImage.response(mapper.image(productId));
    }

    @GetMapping("/{productId}")
    public ResponseEntity<Product> detail(@PathVariable("productId") long productId) {
        return ResponseEntity.of(products.findById(productId));
    }
}
