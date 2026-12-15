package cn.edu.shoppinglab.product;

import java.util.List;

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

    public ProductController(ProductService products) {
        this.products = products;
    }

    @GetMapping
    public List<Product> search(@RequestParam(required = false) String keyword,
                                @RequestParam(required = false) Long categoryId) {
        return products.search(keyword, categoryId);
    }

    @GetMapping("/{productId}")
    public ResponseEntity<Product> detail(@PathVariable long productId) {
        return ResponseEntity.of(products.findById(productId));
    }
}
