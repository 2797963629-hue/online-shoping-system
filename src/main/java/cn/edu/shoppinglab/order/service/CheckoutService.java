package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.address.AddressMapper;
import cn.edu.shoppinglab.cart.CartMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.validation.InputValidator;
import cn.edu.shoppinglab.inventory.InventoryService;
import cn.edu.shoppinglab.order.dto.CheckoutLine;
import cn.edu.shoppinglab.order.dto.CheckoutRequest;
import cn.edu.shoppinglab.order.dto.CheckoutResult;
import cn.edu.shoppinglab.order.dto.CheckoutSelection;
import cn.edu.shoppinglab.order.dto.OrderDetail;
import cn.edu.shoppinglab.order.mapper.CheckoutMapper;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Objects;
import java.util.TreeMap;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
public class CheckoutService {
    private record Intent(int quantity, BigDecimal price) {}

    private final ChangeEvents changes;
    private final CheckoutMapper checkout;
    private final CartMapper cartItems;
    private final AddressMapper addresses;
    private final OrderQueryService query;
    private final OrderStatusMapper flow;
    private final InventoryService inventory;

    public CheckoutService(CheckoutMapper checkout, CartMapper cartItems, AddressMapper addresses,
                           OrderQueryService query, InventoryService inventory,
                           OrderStatusMapper flow, ChangeEvents changes) {
        this.changes = changes;
        this.flow = flow;
        this.checkout = checkout;
        this.cartItems = cartItems;
        this.addresses = addresses;
        this.query = query;
        this.inventory = inventory;
    }

    @Transactional(readOnly=true)
    public CheckoutResult find(long user, UUID requestId) {
        var group = checkout.find(user, requestId.toString());
        if (group == null) throw new BusinessException(HttpStatus.NOT_FOUND, "暂未查询到成交记录。");
        return result(group.groupId(), query.orders(user, null, null, group.groupId()));
    }

    @Transactional(isolation=Isolation.READ_COMMITTED)
    public CheckoutResult purchase(long user, CheckoutRequest input, boolean cart) {
        if (input.expectedUserId() != null && input.expectedUserId() != user)
            throw new BusinessException(HttpStatus.FORBIDDEN, "登录账户已切换，请重新打开购买页。");
        if (input.requestId() == null || input.items() == null || input.items().isEmpty()
                || input.items().size() > 100 || (!cart && input.items().size() != 1))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请提供请求号并选择 1 至 100 种商品。");

        var intents = new TreeMap<Long, Intent>();
        for (CheckoutSelection line : input.items()) {
            if (line == null || line.productId() == null || line.productId() < 1 || intents.containsKey(line.productId()))
                throw new BusinessException(HttpStatus.BAD_REQUEST, "商品编号无效或重复。");
            int qty = InputValidator.integer(line.quantity(), "购买数量必须为正整数。");
            if (qty < 1) throw new BusinessException(HttpStatus.BAD_REQUEST, "购买数量必须为正整数。");
            intents.put(line.productId(), new Intent(qty, InputValidator.price(line.confirmedPrice())));
        }

        if ((input.addressId() != null && input.addressId() < 1)
                || (input.revision() != null && (input.revision() < 1 || input.revision() > 4294967295L)))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "无效的收货地址或地址版本。");
        String token = input.requestId().toString();
        String source = cart ? "CART" : "DIRECT";
        checkout.reserve(user, token, source, input.addressId(), input.revision());
        var group = checkout.find(user, token);
        long groupId = group.groupId();
        if (group.hasOrders()) {
            // 必须先查成交快照。此前的购物车行或地址在重试时可能已不存在。
            if (!(group.source().equals(source) || (!cart && group.source().equals("LEGACY")))
                    || !Objects.equals(input.addressId(), group.addressId())
                    || !Objects.equals(input.revision(), group.revision())) throw conflict();
            var previous = query.orders(user, null, null, groupId);
            if (previous.isEmpty()) throw new IllegalStateException("结算组缺少订单明细");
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
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择收货地址。");
        var address = addresses.lockAddress(user, input.addressId());
        if (address == null || address.revision() != input.revision())
            throw new BusinessException(HttpStatus.CONFLICT, "收货地址已变更或不存在，请重新确认。");
        if (!cart) {
            // READ_COMMITTED 下只提前拒绝库存已不足的直购。不以普通读批准成交。
            var line = intents.firstEntry();
            var intent = line.getValue();
            String name = checkout.shortageName(user, line.getKey(), intent.price(), intent.quantity());
            if (name != null) throw shortage(name);
        }
        checkout.shipTo(groupId, address);

        // 所有请求均按商品编号升序锁定，先复核全部行，再拆单。
        if (cart) for (var entry : intents.entrySet()) {
            if (!Objects.equals(cartItems.lockItem(user, entry.getKey()), entry.getValue().quantity()))
                throw new BusinessException(HttpStatus.CONFLICT, "购物车已变更，请重新确认数量。");
        }
        var shops = new LinkedHashMap<Long, List<CheckoutMapper.Offer>>();
        for (var entry : intents.entrySet()) {
            var offer = checkout.lockProduct(entry.getKey());
            if (offer == null || offer.isActive() == 0 || offer.blocked() == 1 || offer.enabled() == 0)
                throw new BusinessException(HttpStatus.CONFLICT, "商品已下架或店铺暂停营业。");
            if (offer.ownerId() == user)
                throw new BusinessException(HttpStatus.CONFLICT, "不能购买自己店铺的商品。");
            if (offer.unitPrice().compareTo(entry.getValue().price()) != 0)
                throw new BusinessException(HttpStatus.CONFLICT, offer.productName() + " 售价已调整，请核对最新价格。");
            if (offer.stockQty() < entry.getValue().quantity())
                throw shortage(offer.productName());
            shops.computeIfAbsent(offer.shopId(), ignored -> new ArrayList<>()).add(offer);
        }
        var lines = new ArrayList<CheckoutLine>(intents.size());
        for (var shop : shops.values()) {
            long shopId = shop.getFirst().shopId();
            checkout.addOrder(groupId, shopId, shop.getFirst().shopName());
            long orderId = checkout.orderId();
            flow.log(orderId, user, null, "UNPAID");
            changes.purchase(user, shopId);
            for (var item : shop) {
                int qty = intents.get(item.productId()).quantity();
                lines.add(new CheckoutLine(orderId, shopId, item.productId(), item.productName(),
                        item.unitPrice(), qty, item.stockQty()));
            }
        }
        if (checkout.addItems(lines) != lines.size())
            throw new IllegalStateException("订单明细写入不完整");
        inventory.reserve(user, lines);
        if (cart) {
            if (cartItems.removeSelected(user, lines) != lines.size())
                throw new BusinessException(HttpStatus.CONFLICT, "购物车已变更，请重新确认。");
            changes.cart(user);
        }
        return result(groupId, query.orders(user, null, null, groupId));
    }

    private BusinessException conflict() {
        return new BusinessException(HttpStatus.CONFLICT, "该请求号已用于不同的购买内容或收货地址。");
    }

    private BusinessException shortage(String name) {
        return new BusinessException(HttpStatus.CONFLICT, name + " 库存不足，请调整数量。");
    }

    private CheckoutResult result(long groupId, List<OrderDetail> orders) {
        if (orders.isEmpty()) throw new IllegalStateException("结算组缺少订单明细");
        var amount = orders.stream().map(OrderDetail::orderAmount).reduce(BigDecimal.ZERO, BigDecimal::add);
        return new CheckoutResult(groupId, amount, orders);
    }
}
