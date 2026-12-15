package cn.edu.shoppinglab.order.dto;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;

public record OrderDetail(long groupId, String source, long orderId, LocalDateTime createdAt, String loginName,
             long shopId, String shopName, String recipient, String phone, String location,
             List<OrderLine> items, BigDecimal orderAmount, String refundStatus, String refundReason,
             String rejectionReason, BigDecimal refundAmount,
             String productName, long quantity, BigDecimal salePrice, String payStatus, String orderStatus,
             Long deadlineMs, LocalDateTime paidAt, String trackingNo, LocalDateTime shippedAt) {}
