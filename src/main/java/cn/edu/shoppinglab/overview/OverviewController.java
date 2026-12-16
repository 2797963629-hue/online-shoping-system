package cn.edu.shoppinglab.overview;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class OverviewController {
    private final MerchantAccess merchant;
    private final SessionAccess access;
    private final OverviewService service;

    public OverviewController(MerchantAccess merchant, SessionAccess access, OverviewService service) {
        this.merchant = merchant;
        this.access = access;
        this.service = service;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    @GetMapping("/merchant/overview")
    public OverviewService.Merchant shop(HttpServletRequest request) {
        return service.shop(merchant.store(request).shopId());
    }

    @GetMapping("/admin/overview")
    public OverviewService.Platform platform(HttpServletRequest request) {
        access.requireRole(request, "admin");
        return service.platform();
    }
}
