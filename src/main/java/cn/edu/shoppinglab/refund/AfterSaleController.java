package cn.edu.shoppinglab.refund;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class AfterSaleController {
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final DisputeMapper disputes;
    private final DisputeService service;
    private final StatisticsMapper statistics;

    public AfterSaleController(SessionAccess access, MerchantAccess merchant, DisputeMapper disputes,
                               DisputeService service, StatisticsMapper statistics) {
        this.access = access;
        this.merchant = merchant;
        this.disputes = disputes;
        this.service = service;
        this.statistics = statistics;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    @PutMapping(value="/me/orders/{order}/disputes", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void apply(HttpServletRequest request, @PathVariable long order, @RequestBody DisputeService.Appeal body) {
        service.apply(access.customer(request), order, body);
    }

    @GetMapping("/admin/disputes")
    public List<DisputeMapper.Case> queue(HttpServletRequest request) {
        access.requireRole(request, "admin");
        return disputes.cases();
    }

    @PutMapping(value="/admin/disputes/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(HttpServletRequest request, @PathVariable long id, @RequestBody Map<String,String> body) {
        service.decide(access.requireRole(request, "admin"), id, body);
    }

    @PutMapping(value="/admin/disputes/{id}/proof", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void requestProof(HttpServletRequest request, @PathVariable long id, @RequestBody DisputeService.Proof body) {
        service.requestProof(access.requireRole(request, "admin"), id, body);
    }

    @PutMapping(value="/me/orders/{order}/disputes/{id}/proof", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void buyerProof(HttpServletRequest request, @PathVariable long order, @PathVariable long id,
                           @RequestBody DisputeService.Proof body) {
        service.submitProof(access.customer(request), null, order, id, body);
    }

    @PutMapping(value="/merchant/orders/{order}/disputes/{id}/proof", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void shopProof(HttpServletRequest request, @PathVariable long order, @PathVariable long id,
                          @RequestBody DisputeService.Proof body) {
        service.submitProof(null, merchant.store(request).shopId(), order, id, body);
    }

    @GetMapping("/admin/statistics")
    public List<StatisticsMapper.Summary> platform(HttpServletRequest request) {
        access.requireRole(request, "admin");
        return statistics.summary(null);
    }

    @GetMapping("/merchant/statistics")
    public List<StatisticsMapper.Summary> shop(HttpServletRequest request) {
        return statistics.summary(merchant.store(request).shopId());
    }
}
