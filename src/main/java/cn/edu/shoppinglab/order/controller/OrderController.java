package cn.edu.shoppinglab.order.controller;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.order.dto.OrderDetail;
import cn.edu.shoppinglab.order.service.OrderQueryService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class OrderController {
    private final MerchantAccess merchant;
    private final OrderQueryService orders;

    public OrderController(MerchantAccess merchant,
                           OrderQueryService orders) {
        this.merchant = merchant;
        this.orders = orders;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    @GetMapping("/me/orders")
    public List<OrderDetail> orders(HttpServletRequest request,
                                         @RequestParam(name="orderId", required=false) Long orderId,
                                         @RequestParam(name="groupId", required=false) Long groupId) {
        return orders.orders(SessionAccess.currentUser(request), null, orderId, groupId);
    }

    @GetMapping("/merchant/orders")
    public List<OrderDetail> sales(HttpServletRequest request,
                                             @RequestParam(name="orderId", required=false) Long orderId) {
        return orders.orders(null, merchant.store(request).shopId(), orderId, null);
    }

    @GetMapping("/merchant/orders/page")
    public OrderQueryService.Page page(HttpServletRequest request,
                                       @RequestParam(required=false) String limit,
                                       @RequestParam(required=false) String state,
                                       @RequestParam(required=false) String cursor) {
        return orders.page(merchant.store(request).shopId(), limit, state, cursor);
    }
}
