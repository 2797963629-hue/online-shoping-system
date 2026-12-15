package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Map;
import java.util.Set;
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

    public record Review(RefundService.Decision decision, String rejectionReason, Long refundId) {}

    @PutMapping(value="/me/orders/{id}/refund", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void apply(@PathVariable("id") long id, @RequestBody Map<String,String> body, HttpServletRequest request) {
        long user = access.customer(request);
        if (!Set.of("reason", "requestId").containsAll(body.keySet()))
            throw AfterSaleService.invalid("仅支持店铺订单全额退款。");
        service.apply(user, id, body.get("requestId"), body.get("reason"));
    }

    @PutMapping(value="/me/orders/{id}/refund/{refundId}/withdraw", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void withdraw(@PathVariable long id, @PathVariable long refundId, HttpServletRequest request) {
        service.withdraw(access.customer(request), id, refundId);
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
        service.review(shop.shopId(), shop.ownerId(), id, body.refundId(), body.decision(), body.rejectionReason());
    }
}
