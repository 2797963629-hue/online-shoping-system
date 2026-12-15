package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.order.dto.OrderDetail;
import cn.edu.shoppinglab.order.service.OrderQueryService;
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
public class ReturnController {
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final ReturnService service;
    private final OrderQueryService orders;

    public ReturnController(SessionAccess access, MerchantAccess merchant, ReturnService service, OrderQueryService orders) {
        this.access = access;
        this.merchant = merchant;
        this.service = service;
        this.orders = orders;
    }

    public record Shipping(String carrier, String trackingNo) {}
    public record Review(RefundService.Decision decision, String returnAddress, String rejectionReason) {}
    public record Inspection(RefundService.Decision decision, String note) {}

    @GetMapping("/merchant/returns")
    public ResponseEntity<List<OrderDetail>> queue(HttpServletRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(orders.returns(merchant.store(request).shopId()));
    }

    @PutMapping(value="/me/orders/{order}/returns", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void apply(HttpServletRequest request, @PathVariable long order, @RequestBody Map<String,String> body) {
        long user = access.customer(request);
        if (!Set.of("requestId","reason").equals(body.keySet()))
            throw AfterSaleService.invalid("按店铺订单整单退货，请仅提交请求号和原因。");
        service.apply(user, order, body.get("requestId"), body.get("reason"));
    }

    @PutMapping(value="/me/orders/{order}/returns/{id}/withdraw", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void withdraw(HttpServletRequest request, @PathVariable long order, @PathVariable long id) {
        service.withdraw(access.customer(request), order, id);
    }

    @PutMapping(value="/me/orders/{order}/returns/{id}/shipment", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void send(HttpServletRequest request, @PathVariable long order, @PathVariable long id, @RequestBody Shipping body) {
        service.send(access.customer(request), order, id, body.carrier(), body.trackingNo());
    }

    @PutMapping(value="/merchant/orders/{order}/returns/{id}/review", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(HttpServletRequest request, @PathVariable long order, @PathVariable long id, @RequestBody Review body) {
        service.review(merchant.store(request), order, id, body.decision(), body.returnAddress(), body.rejectionReason());
    }

    @PutMapping(value="/merchant/orders/{order}/returns/{id}/inspection", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void inspect(HttpServletRequest request, @PathVariable long order, @PathVariable long id,
                        @RequestBody Inspection body) {
        service.inspect(merchant.store(request), order, id, body.decision(), body.note());
    }
}
