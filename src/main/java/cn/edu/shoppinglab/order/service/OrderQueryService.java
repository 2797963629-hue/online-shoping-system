package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.order.dto.OrderDetail;
import cn.edu.shoppinglab.order.dto.OrderLine;
import cn.edu.shoppinglab.order.mapper.OrderQueryMapper;
import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;

@Service
public class OrderQueryService {
    private final OrderQueryMapper query;

    public OrderQueryService(OrderQueryMapper query) {
        this.query = query;
    }

    public List<OrderDetail> orders(Long user, Long shop, Long id, Long group) {
        return orders(user, shop, id, group, false);
    }

    public List<OrderDetail> returns(long shop) {
        return orders(null, shop, null, null, true);
    }

    private List<OrderDetail> orders(Long user, Long shop, Long id, Long group, boolean returnsOnly) {
        var grouped = query.rows(user,shop,id,group,returnsOnly).stream().collect(
                Collectors.groupingBy(OrderQueryMapper.Row::orderId, LinkedHashMap::new, Collectors.toList()));
        return grouped.values().stream().map(lines -> {
            var first = lines.getFirst();
            var items = lines.stream().map(r -> new OrderLine(r.productId(), r.productName(), r.nameSource(),
                                                       r.quantity(), r.salePrice())).toList();
            BigDecimal amount = items.stream().map(i -> i.salePrice().multiply(BigDecimal.valueOf(i.quantity())))
                    .reduce(BigDecimal.ZERO, BigDecimal::add);
            boolean showAddress = shop == null || switch (first.orderStatus()) {
                case "TO_SHIP", "SHIPPED", "COMPLETED", "LEGACY" -> true;
                default -> false;
            };
            var request = first.returnId() == null ? null : new OrderDetail.ReturnDetail(
                    first.returnId(), first.returnStatus(), first.returnReason(), first.returnAmount(),
                    first.requestedAt(), first.returnAddress(), first.returnRejection(), first.reviewedAt(),
                    first.carrier(), first.returnTrackingNo(), first.sentAt(), first.inspectionNote(),
                    first.inspectedAt(), first.withdrawnAt(), first.returnDeadline(), first.receivedAt(),
                    first.autoRefundedAt());
            var dispute = first.disputeId() == null ? null : new OrderDetail.Dispute(first.disputeId(),
                    first.disputeKind(), first.disputeStatus(), first.evidence(), first.decisionNote(), first.decidedAt(),
                    first.openedByRole(), first.proofRequest(), first.proofDeadline(), first.proofOpen(),
                    first.buyerProof(), first.merchantProof());
            return new OrderDetail(first.groupId(), first.source(), first.orderId(), first.createdAt(), first.loginName(),
                    first.shopId(), first.shopName(), showAddress ? first.recipient() : null,
                    showAddress ? first.phone() : null, showAddress ? first.location() : null,
                    items, amount, first.refundId(), first.refundStatus(), first.refundReason(), first.rejectionReason(), first.refundAmount(),
                    items.size()==1 ? first.productName() : null, items.stream().mapToLong(OrderLine::quantity).sum(),
                    items.size()==1 ? first.salePrice() : null, first.payStatus(), first.orderStatus(),
                    first.deadlineMs(), first.paidAt(), first.trackingNo(), first.shippedAt(), request, dispute);
        }).toList();
    }
}
