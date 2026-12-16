package cn.edu.shoppinglab.order.dto;

import java.math.BigDecimal;

public record OrderLine(long productId, String productName, String nameSource, int quantity,
                        BigDecimal salePrice, boolean hasImage, long editVersion) {}
