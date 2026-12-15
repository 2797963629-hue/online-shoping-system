package cn.edu.shoppinglab.order.controller;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import cn.edu.shoppinglab.order.service.OrderStatusService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class OrderStatusController {
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final OrderStatusService service;

    public OrderStatusController(SessionAccess access,
                                 MerchantAccess merchant,
                                 OrderStatusService service) {
        this.access = access;
        this.merchant = merchant;
        this.service = service;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    @GetMapping("/me/orders/{id}/events")
    public List<OrderStatusMapper.Event> events(HttpServletRequest request, @PathVariable("id") long id) {
        return service.events(id, access.requireRole(request,"customer"), null);
    }

    @GetMapping("/merchant/orders/{id}/events")
    public List<OrderStatusMapper.Event> shopEvents(HttpServletRequest request, @PathVariable("id") long id) {
        return service.events(id, null, merchant.store(request).shopId());
    }
}
