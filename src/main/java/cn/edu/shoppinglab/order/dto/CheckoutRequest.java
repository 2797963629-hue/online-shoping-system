package cn.edu.shoppinglab.order.dto;

import java.util.List;
import java.util.UUID;

public record CheckoutRequest(UUID requestId, Long expectedUserId, Long addressId, Long revision, List<CheckoutSelection> items) {}
