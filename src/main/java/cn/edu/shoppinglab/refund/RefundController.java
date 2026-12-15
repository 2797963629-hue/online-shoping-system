package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class RefundController {
    private final SessionAccess access;
    private final RefundService service;
    private final RefundMapper refunds;
    private final MerchantAccess merchant;

    public RefundController(SessionAccess access, RefundService service, RefundMapper refunds, MerchantAccess merchant) {
        this.merchant = merchant;
        this.access = access;
        this.service = service;
        this.refunds = refunds;
    }

    public record Request(String reason) {}
    public record Review(RefundService.Decision decision, String rejectionReason) {}

    @PutMapping(value="/me/orders/{id}/refund", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void apply(@PathVariable("id") long id, @RequestBody Request body, HttpServletRequest request) {
        service.apply(access.requireRole(request, "customer"), id, body.reason());
    }

    @GetMapping("/merchant/refunds")
    public ResponseEntity<List<RefundMapper.Application>> applications(HttpServletRequest request) {
        var shop = merchant.store(request);
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(refunds.applications(shop.shopId()));
    }

    @PutMapping(value="/merchant/refunds/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(@PathVariable("id") long id, @RequestBody Review body, HttpServletRequest request) {
        var shop = merchant.store(request);
        service.review(shop.shopId(), shop.ownerId(), id, body.decision(), body.rejectionReason());
    }
}
