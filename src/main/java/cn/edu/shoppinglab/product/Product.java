package cn.edu.shoppinglab.product;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.math.BigDecimal;
import org.apache.ibatis.annotations.AutomapConstructor;

public record Product(long productId, String productName, long categoryId,
                      String categoryName, BigDecimal unitPrice, int stockQty, long shopId, String shopName,
                      long editVersion, boolean hasImage,
                      @JsonInclude(JsonInclude.Include.NON_NULL) String description,
                      @JsonInclude(JsonInclude.Include.NON_NULL) String specifications) {
    @AutomapConstructor
    public Product {}

    public Product(long productId, String productName, long categoryId,
                   String categoryName, BigDecimal unitPrice, int stockQty, long shopId, String shopName,
                   long editVersion, boolean hasImage) {
        this(productId, productName, categoryId, categoryName, unitPrice, stockQty, shopId, shopName,
                editVersion, hasImage, null, null);
    }
}
