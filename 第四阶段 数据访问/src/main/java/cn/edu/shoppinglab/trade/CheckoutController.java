package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.web.bind.annotation.*;

@RestController
public class CheckoutController {
    private final SessionAccess access;
    private final CheckoutService checkout;

    public CheckoutController(SessionAccess access, CheckoutService checkout) {
        this.access = access;
        this.checkout = checkout;
    }

    @PostMapping(value = "/api/orders", consumes = "application/json")
    public CheckoutMapper.Receipt purchase(@RequestBody CheckoutService.Purchase purchase, HttpServletRequest request) {
        return checkout.purchase(access.requireRole(request, "customer"), purchase);
    }
}
