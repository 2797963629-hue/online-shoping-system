package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutService {
    public record Purchase(UUID requestId, Long productId, BigDecimal quantity, BigDecimal confirmedPrice,
                           Long expectedUserId) {}
    private final CheckoutMapper orders;

    private final InventoryService inventory;

    public CheckoutService(CheckoutMapper orders, InventoryService inventory) {
        this.orders = orders;
        this.inventory = inventory;
    }

    // A retry waiting on the same request must see the first transaction’s committed receipt.
    @Transactional(isolation = Isolation.READ_COMMITTED)
    public CheckoutMapper.Receipt purchase(long userId, Purchase input) {
        if (input.expectedUserId() != null && input.expectedUserId() != userId)
            throw new ShopInput(HttpStatus.FORBIDDEN, "登录账户已切换，请重新打开购买页。");
        if (input.requestId() == null || input.productId() == null || input.productId() < 1)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "缺少购买请求标识或有效商品编号。");
        int quantity = ShopInput.integer(input.quantity(), "购买数量必须为正整数。");
        if (quantity < 1) throw new ShopInput(HttpStatus.BAD_REQUEST, "购买数量必须为正整数。");
        BigDecimal price = ShopInput.price(input.confirmedPrice());
        Long shopId = orders.shopId(input.productId());
        if (shopId == null) throw new ShopInput(HttpStatus.CONFLICT, "商品不存在。");
        orders.reserve(userId, input.requestId().toString(), shopId);
        long id = orders.reservedId();
        var existing = orders.receipt(id);
        if (existing != null) {
            if (existing.productId() != input.productId() || existing.quantity() != quantity
                    || existing.salePrice().compareTo(price) != 0)
                throw new ShopInput(HttpStatus.CONFLICT, "该请求已用于另一笔购买。");
            return existing;
        }
        var offer = orders.lockProduct(input.productId());
        if (offer == null || offer.isActive() == 0 || offer.blocked() == 1 || offer.enabled() == 0)
            throw new ShopInput(HttpStatus.CONFLICT, "商品已下架或不存在。");
        if (offer.ownerId() == userId)
            throw new ShopInput(HttpStatus.CONFLICT, "不能购买自己店铺的商品。");
        if (offer.unitPrice().compareTo(price) != 0)
            throw new ShopInput(HttpStatus.CONFLICT, "售价已调整，请核对最新价格后重新确认。");
        if (offer.stockQty() < quantity)
            throw new ShopInput(HttpStatus.CONFLICT, "库存不足，请调整购买数量。");
        inventory.trade(shopId, input.productId(), userId, id, -quantity);
        orders.addItem(id, input.productId(), quantity, offer.unitPrice());
        return new CheckoutMapper.Receipt(id, input.productId(), quantity, offer.unitPrice(),
                offer.unitPrice().multiply(BigDecimal.valueOf(quantity)));
    }
}
