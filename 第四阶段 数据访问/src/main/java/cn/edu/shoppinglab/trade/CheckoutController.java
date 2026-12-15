package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import org.springframework.web.bind.annotation.*;

@RestController
public class CheckoutController {
    private final SessionAccess access;
    private final CheckoutService checkout;

    public CheckoutController(SessionAccess access, CheckoutService checkout) {
        this.access = access;
        this.checkout = checkout;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    public record Purchase(UUID requestId, Long productId, BigDecimal quantity, BigDecimal confirmedPrice,
                           Long expectedUserId, Long addressId, Long revision) {}
    public record Receipt(long orderId, long productId, long quantity, BigDecimal salePrice,
                          BigDecimal orderAmount, long groupId, String payStatus) {}

    @PostMapping(value="/api/orders", consumes="application/json")
    public Receipt purchase(@RequestBody Purchase p, HttpServletRequest request) {
        var line = new CheckoutService.Selection(p.productId(), p.quantity(), p.confirmedPrice());
        var input = new CheckoutService.Request(p.requestId(), p.expectedUserId(), p.addressId(), p.revision(), List.of(line));
        var order = checkout.purchase(access.requireRole(request, "customer"), input, false).orders().getFirst();
        return new Receipt(order.orderId(), line.productId(), order.quantity(), order.salePrice(),
                           order.orderAmount(), order.groupId(), order.payStatus());
    }

    @PostMapping(value="/api/checkouts", consumes="application/json")
    public CheckoutService.Result submit(@RequestBody CheckoutService.Request input, HttpServletRequest request) {
        return checkout.purchase(access.requireRole(request, "customer"), input, true);
    }

    @GetMapping("/api/checkouts/{token}")
    public CheckoutService.Result find(@PathVariable("token") UUID token, HttpServletRequest request) {
        return checkout.find(access.requireRole(request, "customer"), token);
    }
}
