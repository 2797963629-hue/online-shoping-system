package cn.edu.shoppinglab.order.dto;

import java.math.BigDecimal;

public record CheckoutSelection(Long productId, BigDecimal quantity, BigDecimal confirmedPrice) {}
