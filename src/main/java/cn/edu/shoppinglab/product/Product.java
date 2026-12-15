package cn.edu.shoppinglab.product;

import java.math.BigDecimal;

public record Product(long productId, String productName, long categoryId,
                      String categoryName, BigDecimal unitPrice, int stockQty, long shopId, String shopName,
                      long editVersion, boolean hasImage) {
}
