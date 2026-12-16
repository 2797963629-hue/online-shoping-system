package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.events.ChangeEvents;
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
    private final ChangeEvents changes;
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final ReturnService service;
    private final OrderQueryService orders;

    private final ReturnAddressMapper addresses;
    private final ReturnDeadlineScheduler scheduler;

    public ReturnController(SessionAccess access, MerchantAccess merchant, ReturnService service, OrderQueryService orders,
                            ReturnAddressMapper addresses, ReturnDeadlineScheduler scheduler, ChangeEvents changes) {
        this.changes = changes;
        this.addresses = addresses;
        this.scheduler = scheduler;
        this.access = access;
        this.merchant = merchant;
        this.service = service;
        this.orders = orders;
    }

    public record Shipping(String carrier, String trackingNo) {}
    public record Review(RefundService.Decision decision, String rejectionReason) {}
    public record Inspection(RefundService.Decision decision, String note) {}

    public record Address(String recipient, String phone, String location) {}

    @GetMapping("/merchant/return-address")
    public ResponseEntity<Address> address(HttpServletRequest request) {
        var row = addresses.get(merchant.store(request).shopId());
        var result = row == null ? new Address("", "", "") : new Address(row.recipient(), row.phone(), row.location());
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(result);
    }

    @PutMapping(value="/merchant/return-address", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void saveAddress(HttpServletRequest request, @RequestBody Address input) {
        long shop = merchant.store(request).shopId();
        String recipient = AfterSaleService.required(input.recipient(), 40, "收件人");
        String phone = AfterSaleService.required(input.phone(), 24, "联系电话");
        String location = AfterSaleService.required(input.location(), 220, "退货地址");
        if (!phone.matches("[+]?[0-9][0-9 -]{5,22}[0-9]") || phone.replaceAll("[^0-9]", "").length() < 7)
            throw AfterSaleService.invalid("联系电话至少包含 7 位数字，可使用区号、空格和短横线。");
        addresses.save(shop, recipient, phone, location);
        changes.settings(shop);
        scheduler.addressSaved(shop);
    }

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
        service.review(merchant.store(request), order, id, body.decision(), body.rejectionReason());
    }

    @PutMapping(value="/merchant/orders/{order}/returns/{id}/receipt", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void receive(HttpServletRequest request, @PathVariable long order, @PathVariable long id) {
        service.receive(merchant.store(request), order, id);
    }

    @PutMapping(value="/merchant/orders/{order}/returns/{id}/inspection", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void inspect(HttpServletRequest request, @PathVariable long order, @PathVariable long id,
                        @RequestBody Inspection body) {
        service.inspect(merchant.store(request), order, id, body.decision(), body.note());
    }
}
