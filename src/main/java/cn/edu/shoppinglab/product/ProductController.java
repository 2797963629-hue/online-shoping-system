package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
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

    @GetMapping("/page")
    public ResponseEntity<ProductService.Page> page(
            @RequestParam(required=false) String keyword, @RequestParam(required=false) String categoryId,
            @RequestParam(required=false) String inStock, @RequestParam(required=false) String sort,
            @RequestParam(required=false) String page, @RequestParam(required=false) String pageSize) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(products.page(keyword, categoryId, inStock, sort, page, pageSize));
    }

    @GetMapping("/categories")
    public ResponseEntity<List<Category>> categories() {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(products.categories());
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
