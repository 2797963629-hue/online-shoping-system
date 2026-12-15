package cn.edu.shoppinglab.shipment;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class ShipmentController {
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final ShipmentService service;

    public ShipmentController(SessionAccess access,
                              MerchantAccess merchant,
                              ShipmentService service) {
        this.access = access;
        this.merchant = merchant;
        this.service = service;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    public record Shipping(String trackingNo) {}

    @PutMapping(value="/merchant/orders/{id}/ship", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void ship(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Shipping input) {
        service.ship(merchant.store(request), id, input.trackingNo());
    }

    @PutMapping(value="/me/orders/{id}/receive", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void receive(HttpServletRequest request, @PathVariable("id") long id) {
        service.receive(access.requireRole(request,"customer"), id);
    }
}
