package cn.edu.shoppinglab.shop;

import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class ShopController {
    private final SessionAccess access;
    private final ShopMapper shops;
    private final ShopService service;

    public ShopController(SessionAccess access,
                          ShopMapper shops,
                          ShopService service) {
        this.access = access;
        this.shops = shops;
        this.service = service;
    }

    public record Progress(ShopMapper.Store shop, ShopMapper.Application application) {}

    @ModelAttribute
    public void noCache(HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }

    @GetMapping("/me/shop")
    public Progress progress(HttpServletRequest request) {
        long user = access.requireRole(request, "customer");
        return new Progress(shops.owned(user), shops.latest(user));
    }

    @PostMapping(value="/me/shop-applications", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void apply(@RequestBody ShopService.Form form, HttpServletRequest request) {
        service.apply(access.requireRole(request, "customer"), form);
    }
}
