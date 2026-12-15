package cn.edu.shoppinglab.order.dto;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;

public record OrderDetail(long groupId, String source, long orderId, LocalDateTime createdAt, String loginName,
             long shopId, String shopName, String recipient, String phone, String location,
             List<OrderLine> items, BigDecimal orderAmount, Long refundId, String refundStatus, String refundReason,
             String rejectionReason, BigDecimal refundAmount,
             String productName, long quantity, BigDecimal salePrice, String payStatus, String orderStatus,
             Long deadlineMs, LocalDateTime paidAt, String trackingNo, LocalDateTime shippedAt,
             ReturnDetail returnRequest, Dispute dispute) {
    public record ReturnDetail(long returnId, String status, String reason, BigDecimal refundAmount,
            LocalDateTime requestedAt, String returnAddress, String rejectionReason, LocalDateTime reviewedAt,
            String carrier, String trackingNo, LocalDateTime sentAt, String inspectionNote,
            LocalDateTime inspectedAt, LocalDateTime withdrawnAt, LocalDateTime deadlineAt,
            LocalDateTime receivedAt, LocalDateTime autoRefundedAt) {}

    public record Dispute(long disputeId, String kind, String status, String evidence, String decisionNote,
                          LocalDateTime decidedAt, String openedByRole, String proofRequest, LocalDateTime proofDeadline,
                          boolean proofOpen, String buyerProof, String merchantProof) {}
}
