package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.order.dto.OrderDetail;
import cn.edu.shoppinglab.order.dto.OrderLine;
import cn.edu.shoppinglab.order.mapper.OrderQueryMapper;
import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.stream.Collectors;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class OrderQueryService {
    private final OrderQueryMapper query;

    public OrderQueryService(OrderQueryMapper query) {
        this.query = query;
    }

    public record Page(List<OrderDetail> items, boolean hasMore, String nextCursor) {}

    // 订单头与明细使用同一次一致性读，避免筛选后恰好发货或退款造成页内状态不一致。
    @Transactional(readOnly=true, isolation=Isolation.REPEATABLE_READ)
    public Page page(long shop, String limit, String state, String cursor) {
        if (limit != null && (!limit.matches("[1-9][0-9]?") || Integer.parseInt(limit) > 50))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "每页订单数应为 1 至 50 的整数。");
        if (state != null && !"TO_SHIP".equals(state))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "不支持该订单筛选条件。");
        int size = limit == null ? 20 : Integer.parseInt(limit);
        boolean ready = state != null;
        var before = OrderPageCursor.decode(cursor, shop, ready);
        var headers = query.headers(shop, ready, before, size + 1);
        if (headers.isEmpty()) return new Page(List.of(), false, null);

        boolean more = headers.size() > size;
        var ids = headers.stream().limit(size).map(OrderQueryMapper.Header::orderId).toList();
        String next = more ? OrderPageCursor.encode(headers.get(size - 1), shop, ready) : null;
        return new Page(assemble(query.pageRows(shop, ids), shop), more, next);
    }

    public List<OrderDetail> orders(Long user, Long shop, Long id, Long group) {
        return orders(user, shop, id, group, false);
    }

    public List<OrderDetail> returns(long shop) {
        return orders(null, shop, null, null, true);
    }

    private List<OrderDetail> orders(Long user, Long shop, Long id, Long group, boolean returnsOnly) {
        return assemble(query.rows(user, shop, id, group, returnsOnly), shop);
    }

    private List<OrderDetail> assemble(List<OrderQueryMapper.Row> rows, Long shop) {
        var grouped = rows.stream().collect(
                Collectors.groupingBy(OrderQueryMapper.Row::orderId, LinkedHashMap::new, Collectors.toList()));
        return grouped.values().stream().map(lines -> {
            var first = lines.getFirst();
            var items = lines.stream().map(r -> new OrderLine(r.productId(), r.productName(), r.nameSource(),
                    r.quantity(), r.salePrice(), r.hasImage(), r.editVersion())).toList();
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
