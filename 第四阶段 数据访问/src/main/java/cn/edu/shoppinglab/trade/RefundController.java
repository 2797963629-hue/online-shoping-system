package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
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

    public RefundController(SessionAccess access, RefundService service, RefundMapper refunds) {
        this.access = access;
        this.service = service;
        this.refunds = refunds;
    }

    public record Request(String reason) {}
    public record Review(RefundService.Decision decision, String rejectionReason) {}

    @PutMapping(value="/me/orders/{id}/refund", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void apply(@PathVariable long id, @RequestBody Request body, HttpServletRequest request) {
        service.apply(access.requireRole(request, "customer"), id, body.reason());
    }

    @GetMapping("/admin/refunds")
    public ResponseEntity<List<RefundMapper.Application>> applications(HttpServletRequest request) {
        access.requireRole(request, "admin");
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(refunds.applications());
    }

    @PutMapping(value="/admin/refunds/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(@PathVariable long id, @RequestBody Review body, HttpServletRequest request) {
        service.review(access.requireRole(request, "admin"), id, body.decision(), body.rejectionReason());
    }
}
