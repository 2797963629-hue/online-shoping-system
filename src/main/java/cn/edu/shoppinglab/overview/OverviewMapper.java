package cn.edu.shoppinglab.overview;

import cn.edu.shoppinglab.product.ProductStatus;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface OverviewMapper {
    record ShopCounts(long toShipCount, long pendingRefundCount, long pendingInspectionCount, long soldOutCount) {}
    record PlatformCounts(long pendingApplicationCount, long pendingDisputeCount, long enabledShopCount,
                          long onSaleCount) {}
    record Line(long orderId, LocalDateTime createdAt, long productId, String productName, int quantity,
                BigDecimal salePrice) {}

    // 与 ShipmentService.ship 的状态检查保持一致。实际发货时仍需锁定订单后复核。
    String READY = """
        FROM sales_order o
        WHERE o.shop_id=#{shop} AND o.order_status='TO_SHIP'
          AND NOT EXISTS (SELECT 1 FROM order_refund r WHERE r.active_order=o.order_id AND r.status='PENDING')
          AND NOT EXISTS (SELECT 1 FROM after_sale_dispute d WHERE d.order_id=o.order_id AND d.status='PENDING')
        """;

    @Select("""
        SELECT (SELECT COUNT(*)
        """ + READY + """
               ) AS to_ship_count,
               (SELECT COUNT(*) FROM order_refund r JOIN sales_order o ON o.order_id=r.order_id
                WHERE o.shop_id=#{shop} AND r.status='PENDING') AS pending_refund_count,
               (SELECT COUNT(*) FROM order_return r JOIN sales_order o ON o.order_id=r.order_id
                WHERE o.shop_id=#{shop} AND r.status='RECEIVED') AS pending_inspection_count,
               (SELECT COUNT(*) FROM product p JOIN shop s ON s.shop_id=p.shop_id
                WHERE p.shop_id=#{shop} AND
        """ + ProductStatus.EXPRESSION + """
                ='SOLD_OUT') AS sold_out_count
        """)
    ShopCounts shopCounts(long shop);

    // 先选订单再关联成交明细，避免多行商品挤占其他订单的名额或被截断。
    @Select("""
        SELECT q.order_id,q.created_at,i.product_id,i.product_name,i.quantity,i.sale_price
        FROM (
            SELECT o.order_id,o.created_at
        """ + READY + """
            ORDER BY o.created_at,o.order_id LIMIT 4
        ) q JOIN order_item i ON i.order_id=q.order_id
        ORDER BY q.created_at,q.order_id,i.product_id
        """)
    List<Line> toShip(long shop);

    @Select("""
        SELECT (SELECT COUNT(*) FROM shop_application WHERE status='PENDING') AS pending_application_count,
               (SELECT COUNT(*) FROM after_sale_dispute WHERE status='PENDING') AS pending_dispute_count,
               (SELECT COUNT(*) FROM shop WHERE enabled=1) AS enabled_shop_count,
               (SELECT COUNT(*) FROM product p JOIN shop s ON s.shop_id=p.shop_id WHERE
        """ + ProductStatus.EXPRESSION + """
                ='ON_SALE') AS on_sale_count
        """)
    PlatformCounts platformCounts();
}
