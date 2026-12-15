package cn.edu.shoppinglab.product;

/** 平台和商家按同一优先级展示主状态，保留各自独立的上下架标记。 */
public enum ProductStatus {
    BLOCKED, SHOP_PAUSED, INACTIVE, SOLD_OUT, ON_SALE;

    public static final String EXPRESSION = """
        CASE WHEN p.blocked=1 THEN 'BLOCKED'
             WHEN s.enabled=0 THEN 'SHOP_PAUSED'
             WHEN p.is_active=0 THEN 'INACTIVE'
             WHEN p.stock_qty=0 THEN 'SOLD_OUT'
             ELSE 'ON_SALE' END
        """;
}
