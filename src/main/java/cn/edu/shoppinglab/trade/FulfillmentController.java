package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class FulfillmentController {
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final FulfillmentService service;

    public FulfillmentController(SessionAccess access, MerchantAccess merchant, FulfillmentService service) {
        this.access = access;
        this.merchant = merchant;
        this.service = service;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    public record Shipping(String trackingNo) {}

    @PutMapping(value="/me/groups/{id}/pay", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void pay(HttpServletRequest request, @PathVariable("id") long id) {
        settle(request, id, FulfillmentService.Action.PAID);
    }

    @PutMapping(value="/me/groups/{id}/cancel", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void cancel(HttpServletRequest request, @PathVariable("id") long id) {
        settle(request, id, FulfillmentService.Action.CANCELLED);
    }

    private void settle(HttpServletRequest request, long id, FulfillmentService.Action action) {
        String state = service.settle(id, access.requireRole(request,"customer"), action);
        if (state.equals(action.name())) return;
        String reason = switch (state) {
            case "EXPIRED" -> "付款已超时，订单已关闭，库存已释放。";
            case "CANCELLED" -> "订单已取消，不能再付款。";
            default -> "订单已付款或为历史订单，不能执行此操作。";
        };
        throw new ShopInput(HttpStatus.CONFLICT, reason);
    }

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

    @GetMapping("/me/orders/{id}/events")
    public List<FulfillmentMapper.Event> events(HttpServletRequest request, @PathVariable("id") long id) {
        return service.events(id, access.requireRole(request,"customer"), null);
    }

    @GetMapping("/merchant/orders/{id}/events")
    public List<FulfillmentMapper.Event> shopEvents(HttpServletRequest request, @PathVariable("id") long id) {
        return service.events(id, null, merchant.store(request).shopId());
    }
}
