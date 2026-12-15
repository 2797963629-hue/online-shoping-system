package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import java.util.*;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutService {
    public record Selection(Long productId, BigDecimal quantity, BigDecimal confirmedPrice) {}
    public record Request(UUID requestId, Long expectedUserId, Long addressId, Long revision, List<Selection> items) {}
    public record Result(long groupId, BigDecimal totalAmount, List<OrderQuery.Order> orders) {}
    private record Intent(int quantity, BigDecimal price) {}

    private final CheckoutMapper checkout;
    private final BasketMapper basket;
    private final OrderQuery query;
    private final FulfillmentMapper flow;
    private final InventoryService inventory;

    public CheckoutService(CheckoutMapper checkout, BasketMapper basket, OrderQuery query, InventoryService inventory,
                           FulfillmentMapper flow) {
        this.flow = flow;
        this.checkout = checkout;
        this.basket = basket;
        this.query = query;
        this.inventory = inventory;
    }

    @Transactional(readOnly=true)
    public Result find(long user, UUID requestId) {
        var group = checkout.find(user, requestId.toString());
        if (group == null) throw new ShopInput(HttpStatus.NOT_FOUND, "暂未查询到成交记录。");
        return result(group.groupId(), query.orders(user, null, null, group.groupId()));
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public Result purchase(long user, Request input, boolean cart) {
        if (input.expectedUserId() != null && input.expectedUserId() != user)
            throw new ShopInput(HttpStatus.FORBIDDEN, "登录账户已切换，请重新打开购买页。");
        if (input.requestId() == null || input.items() == null || input.items().isEmpty()
                || input.items().size() > 100 || (!cart && input.items().size() != 1))
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请提供请求号并选择 1 至 100 种商品。");

        var intents = new TreeMap<Long, Intent>();
        for (Selection line : input.items()) {
            if (line == null || line.productId() == null || line.productId() < 1 || intents.containsKey(line.productId()))
                throw new ShopInput(HttpStatus.BAD_REQUEST, "商品编号无效或重复。");
            int qty = ShopInput.integer(line.quantity(), "购买数量必须为正整数。");
            if (qty < 1) throw new ShopInput(HttpStatus.BAD_REQUEST, "购买数量必须为正整数。");
            intents.put(line.productId(), new Intent(qty, ShopInput.price(line.confirmedPrice())));
        }

        if ((input.addressId() != null && input.addressId() < 1)
                || (input.revision() != null && (input.revision() < 1 || input.revision() > 4294967295L)))
            throw new ShopInput(HttpStatus.BAD_REQUEST, "无效的收货地址或地址版本。");
        String token = input.requestId().toString();
        String source = cart ? "CART" : "DIRECT";
        checkout.reserve(user, token, source, input.addressId(), input.revision());
        var group = checkout.find(user, token);
        long groupId = group.groupId();
        var previous = query.orders(user, null, null, groupId);
        if (!previous.isEmpty()) {
            // 必须先查成交快照。此前的购物车行或地址在重试时可能已不存在。
            if (!(group.source().equals(source) || (!cart && group.source().equals("LEGACY")))
                    || !Objects.equals(input.addressId(), group.addressId())
                    || !Objects.equals(input.revision(), group.revision())) throw conflict();
            for (var order : previous) {
                for (var line : order.items()) {
                    var intent = intents.remove(line.productId());
                    if (intent == null || intent.quantity() != line.quantity()
                            || intent.price().compareTo(line.salePrice()) != 0) throw conflict();
                }
            }
            if (!intents.isEmpty()) throw conflict();
            return result(groupId, previous);
        }

        if (input.addressId() == null || input.revision() == null)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择收货地址。");
        var address = basket.lockAddress(user, input.addressId());
        if (address == null || address.revision() != input.revision())
            throw new ShopInput(HttpStatus.CONFLICT, "收货地址已变更或不存在，请重新确认。");
        checkout.shipTo(groupId, address);

        // 所有请求均按商品编号升序锁定，先复核全部行，再拆单。
        if (cart) for (var entry : intents.entrySet()) {
            if (!Objects.equals(basket.lockItem(user, entry.getKey()), entry.getValue().quantity()))
                throw new ShopInput(HttpStatus.CONFLICT, "购物车已变更，请重新确认数量。");
        }
        var shops = new LinkedHashMap<Long, List<CheckoutMapper.Offer>>();
        for (var entry : intents.entrySet()) {
            var offer = checkout.lockProduct(entry.getKey());
            if (offer == null || offer.isActive() == 0 || offer.blocked() == 1 || offer.enabled() == 0)
                throw new ShopInput(HttpStatus.CONFLICT, "商品已下架或店铺暂停营业。");
            if (offer.ownerId() == user)
                throw new ShopInput(HttpStatus.CONFLICT, "不能购买自己店铺的商品。");
            if (offer.unitPrice().compareTo(entry.getValue().price()) != 0)
                throw new ShopInput(HttpStatus.CONFLICT, offer.productName() + " 售价已调整，请核对最新价格。");
            if (offer.stockQty() < entry.getValue().quantity())
                throw new ShopInput(HttpStatus.CONFLICT, offer.productName() + " 库存不足，请调整数量。");
            shops.computeIfAbsent(offer.shopId(), ignored -> new ArrayList<>()).add(offer);
        }
        for (var shop : shops.values()) {
            long shopId = shop.getFirst().shopId();
            checkout.addOrder(groupId, shopId, shop.getFirst().shopName());
            long orderId = checkout.orderId();
            flow.log(orderId, user, null, "UNPAID");
            for (var item : shop) {
                int qty = intents.get(item.productId()).quantity();
                checkout.addItem(orderId, item, qty);
                inventory.trade(shopId, item.productId(), user, orderId, -qty);
                if (cart && basket.remove(user, item.productId(), qty) != 1)
                    throw new ShopInput(HttpStatus.CONFLICT, "购物车已变更，请重新确认。");
            }
        }
        return result(groupId, query.orders(user, null, null, groupId));
    }

    private ShopInput conflict() {
        return new ShopInput(HttpStatus.CONFLICT, "该请求号已用于不同的购买内容或收货地址。");
    }

    private Result result(long groupId, List<OrderQuery.Order> orders) {
        if (orders.isEmpty()) throw new IllegalStateException("结算组缺少订单明细");
        var amount = orders.stream().map(OrderQuery.Order::orderAmount).reduce(BigDecimal.ZERO, BigDecimal::add);
        return new Result(groupId, amount, orders);
    }
}
