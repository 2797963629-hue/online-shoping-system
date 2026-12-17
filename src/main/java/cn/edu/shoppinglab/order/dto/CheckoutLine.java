package cn.edu.shoppinglab.order.dto;

import java.math.BigDecimal;

/** 仅由结算事务根据已锁定的商品和新建的店铺订单生成，不接收客户端库存。 */
public record CheckoutLine(long orderId, long shopId, long productId, String productName,
                           BigDecimal unitPrice, int quantity, int beforeQty) {}
