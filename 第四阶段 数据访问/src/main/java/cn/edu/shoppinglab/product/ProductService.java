package cn.edu.shoppinglab.product;

import java.util.List;
import java.util.Optional;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly = true)
public class ProductService {
    private final ProductMapper products;

    public ProductService(ProductMapper products) {
        this.products = products;
    }

    public List<Product> search(String keyword, Long categoryId) {
        return products.search(keyword == null ? null : keyword.strip(), categoryId);
    }

    public Optional<Product> findById(long productId) {
        return products.findById(productId);
    }
}
