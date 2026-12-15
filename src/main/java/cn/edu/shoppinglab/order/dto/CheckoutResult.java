package cn.edu.shoppinglab.order.dto;

import java.math.BigDecimal;
import java.util.List;

public record CheckoutResult(long groupId, BigDecimal totalAmount, List<OrderDetail> orders) {}
