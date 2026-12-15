package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.*;
import java.util.stream.Collectors;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface OrderQuery {
    record Row(long groupId, String source, long orderId, LocalDateTime createdAt, String loginName,
               long shopId, String shopName, String recipient, String phone, String location,
               long productId, String productName, String nameSource, int quantity, BigDecimal salePrice,
               String refundStatus, String refundReason, String rejectionReason, BigDecimal refundAmount) {}

    record Line(long productId, String productName, String nameSource, int quantity, BigDecimal salePrice) {}

    record Order(long groupId, String source, long orderId, LocalDateTime createdAt, String loginName,
                 long shopId, String shopName, String recipient, String phone, String location,
                 List<Line> items, BigDecimal orderAmount, String refundStatus, String refundReason,
                 String rejectionReason, BigDecimal refundAmount,
                 String productName, long quantity, BigDecimal salePrice) {}

    // 仅允许本人或本店查询。一次读取所有明细，按子订单聚合，避免金额和退款重复。
    @Select("""
        SELECT d.group_id,d.source,d.order_id,d.created_at,u.login_name,d.shop_id,d.shop_name,
               d.recipient,d.phone,d.location,d.product_id,d.product_name,d.name_source,d.quantity,d.sale_price,
               r.status AS refund_status,r.reason AS refund_reason,r.rejection_reason,r.refund_amount
        FROM v_order_detail d JOIN user_account u ON u.user_id=d.user_id
        LEFT JOIN order_refund r ON r.order_id=d.order_id
        WHERE (d.user_id=#{user} OR d.shop_id=#{shop})
          AND (#{id} IS NULL OR d.order_id=#{id}) AND (#{group} IS NULL OR d.group_id=#{group})
        ORDER BY d.created_at DESC,d.order_id DESC,d.product_id
        """)
    List<Row> rows(Long user, Long shop, Long id, Long group);

    default List<Order> orders(Long user, Long shop, Long id, Long group) {
        var grouped = rows(user,shop,id,group).stream().collect(
                Collectors.groupingBy(Row::orderId, LinkedHashMap::new, Collectors.toList()));
        return grouped.values().stream().map(lines -> {
            var first = lines.getFirst();
            var items = lines.stream().map(r -> new Line(r.productId(), r.productName(), r.nameSource(),
                                                       r.quantity(), r.salePrice())).toList();
            BigDecimal amount = items.stream().map(i -> i.salePrice().multiply(BigDecimal.valueOf(i.quantity())))
                    .reduce(BigDecimal.ZERO, BigDecimal::add);
            return new Order(first.groupId(), first.source(), first.orderId(), first.createdAt(), first.loginName(),
                    first.shopId(), first.shopName(), first.recipient(), first.phone(), first.location(),
                    items, amount, first.refundStatus(), first.refundReason(), first.rejectionReason(), first.refundAmount(),
                    items.size()==1 ? first.productName() : null, items.stream().mapToLong(Line::quantity).sum(),
                    items.size()==1 ? first.salePrice() : null);
        }).toList();
    }
}
