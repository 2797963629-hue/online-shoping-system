package cn.edu.shoppinglab.payment;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class PaymentController {
    private final SessionAccess access;
    private final PaymentService service;

    public PaymentController(SessionAccess access,
                             PaymentService service) {
        this.access = access;
        this.service = service;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    @PutMapping(value="/me/groups/{id}/pay", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void pay(HttpServletRequest request, @PathVariable("id") long id) {
        settle(request, id, PaymentService.Action.PAID);
    }

    @PutMapping(value="/me/groups/{id}/cancel", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void cancel(HttpServletRequest request, @PathVariable("id") long id) {
        settle(request, id, PaymentService.Action.CANCELLED);
    }

    private void settle(HttpServletRequest request, long id, PaymentService.Action action) {
        String state = service.settle(id, access.requireRole(request,"customer"), action);
        if (state.equals(action.name())) return;
        String reason = switch (state) {
            case "EXPIRED" -> "付款已超时，订单已关闭，库存已释放。";
            case "CANCELLED" -> "订单已取消，不能再付款。";
            default -> "订单已付款或为历史订单，不能执行此操作。";
        };
        throw new BusinessException(HttpStatus.CONFLICT, reason);
    }
}
