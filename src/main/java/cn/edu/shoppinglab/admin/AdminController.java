package cn.edu.shoppinglab.admin;

import cn.edu.shoppinglab.category.CategoryMapper;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.product.ProductImage;
import cn.edu.shoppinglab.product.ProductStatus;
import cn.edu.shoppinglab.shop.ShopMapper;
import cn.edu.shoppinglab.shop.ShopService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.http.ResponseEntity;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class AdminController {
    private final SessionAccess access;
    private final ShopMapper shops;
    private final AdminService service;
    private final AdminMapper admin;
    private final CategoryMapper catalog;

    public AdminController(SessionAccess access,
                           ShopMapper shops,
                           AdminService service,
                           AdminMapper admin,
                           CategoryMapper catalog) {
        this.access = access;
        this.shops = shops;
        this.service = service;
        this.admin = admin;
        this.catalog = catalog;
    }

    public record Dashboard(List<ShopMapper.Application> applications, List<AdminMapper.Store> shops,
                            List<CategoryMapper.Category> categories) {}
    public record Category(String name) {}
    public record ShopState(Boolean enabled, String reason, Long expectedLogId) {}
    public record Moderation(Boolean blocked, String reason, Long expectedLogId) {}

    @ModelAttribute
    public void noCache(HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }

    @GetMapping("/admin/platform")
    public Dashboard dashboard(HttpServletRequest request) {
        access.requireRole(request, "admin");
        return new Dashboard(shops.applications(), admin.stores(), catalog.categories());
    }

    @PutMapping(value="/admin/applications/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(@PathVariable long id, @RequestBody ShopService.Review body, HttpServletRequest request) {
        service.review(access.requireRole(request, "admin"), id, body);
    }

    @PostMapping(value="/admin/categories", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void category(@RequestBody Category input, HttpServletRequest request) {
        service.createCategory(access.requireRole(request, "admin"), input.name());
    }

    @PutMapping(value="/admin/shops/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void enable(@PathVariable long id, @RequestBody ShopState input, HttpServletRequest request) {
        service.setShop(access.requireRole(request, "admin"), id, input.enabled(), input.reason(), input.expectedLogId());
    }

    @PutMapping(value="/admin/products/{id}/moderation", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void moderate(@PathVariable long id, @RequestBody Moderation input, HttpServletRequest request) {
        service.setProduct(access.requireRole(request, "admin"), id, input.blocked(), input.reason(), input.expectedLogId());
    }

    @GetMapping("/admin/products")
    public AdminService.Page<AdminMapper.Listing> products(HttpServletRequest request,
            @RequestParam(defaultValue="") String keyword, @RequestParam(required=false) Long shopId,
            @RequestParam(required=false) Long categoryId, @RequestParam(required=false) ProductStatus status,
            @RequestParam(defaultValue="1") int page, @RequestParam(defaultValue="10") int pageSize) {
        access.requireRole(request, "admin");
        return service.products(new AdminMapper.Filter(keyword.strip(), shopId, categoryId, status), page, pageSize);
    }

    @GetMapping("/admin/products/{id}/image")
    public ResponseEntity<byte[]> image(HttpServletRequest request, @PathVariable long id) {
        access.requireRole(request, "admin");
        return ProductImage.response(admin.image(id));
    }

    @GetMapping("/admin/logs")
    public AdminService.Page<AdminLogMapper.Entry> logs(HttpServletRequest request,
            @RequestParam(required=false) AdminLogMapper.Action action,
            @RequestParam(defaultValue="1") int page, @RequestParam(defaultValue="10") int pageSize) {
        access.requireRole(request, "admin");
        return service.events(action, page, pageSize);
    }
}
