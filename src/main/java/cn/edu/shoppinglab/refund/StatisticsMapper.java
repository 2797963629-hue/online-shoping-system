package cn.edu.shoppinglab.refund;

import java.math.BigDecimal;
import java.util.List;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface StatisticsMapper {
    record Summary(long shopId, String shopName, long paidOrders, BigDecimal sales, long refundedOrders,
                   BigDecimal refunds, BigDecimal netSales) {}

    default List<Summary> summary(Long shop) {
        return ranked(shop, null);
    }

    // 先把成交行合并为店铺订单，再和实际退款汇总关联，避免多商品订单重复计算退款。
    @Select("""
        <script>
        WITH paid AS (
            SELECT o.shop_id,o.order_id,SUM(i.sale_price*i.quantity) AS amount
            FROM sales_order o JOIN checkout_group g ON g.group_id=o.group_id
            JOIN order_item i ON i.order_id=o.order_id
            WHERE g.pay_status IN ('LEGACY','PAID') AND (#{shop} IS NULL OR o.shop_id=#{shop})
            GROUP BY o.shop_id,o.order_id
        ), settled AS (
            SELECT order_id,SUM(refund_amount) AS amount FROM v_refund_settlement GROUP BY order_id
        )
        SELECT s.shop_id,s.shop_name,COUNT(p.order_id) AS paid_orders,COALESCE(SUM(p.amount),0) AS sales,
               COUNT(r.order_id) AS refunded_orders,COALESCE(SUM(r.amount),0) AS refunds,
               COALESCE(SUM(p.amount),0)-COALESCE(SUM(r.amount),0) AS net_sales
        FROM shop s LEFT JOIN paid p ON p.shop_id=s.shop_id LEFT JOIN settled r ON r.order_id=p.order_id
        WHERE #{shop} IS NULL OR s.shop_id=#{shop}
        GROUP BY s.shop_id,s.shop_name ORDER BY net_sales DESC,s.shop_id
        <if test="limit != null">LIMIT #{limit}</if>
        </script>
        """)
    List<Summary> ranked(Long shop, Integer limit);
}
