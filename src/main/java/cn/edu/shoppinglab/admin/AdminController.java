package cn.edu.shoppinglab.admin;

import cn.edu.shoppinglab.category.CategoryMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.common.validation.InputValidator;
import cn.edu.shoppinglab.shop.ShopMapper;
import cn.edu.shoppinglab.shop.ShopService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api")
public class AdminController {
    private final SessionAccess access;
    private final ShopMapper shops;
    private final ShopService service;
    private final CategoryMapper catalog;

    public AdminController(SessionAccess access,
                           ShopMapper shops,
                           ShopService service,
                           CategoryMapper catalog) {
        this.access = access;
        this.shops = shops;
        this.service = service;
        this.catalog = catalog;
    }

    public record Dashboard(List<ShopMapper.Application> applications, List<ShopMapper.Store> shops,
                            List<CategoryMapper.Category> categories, List<ShopMapper.Listing> products) {}
    public record Category(String name) {}
    public record ShopState(Boolean enabled) {}
    public record Moderation(Boolean blocked) {}

    @ModelAttribute
    public void noCache(HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }

    @GetMapping("/admin/platform")
    public Dashboard dashboard(HttpServletRequest request) {
        access.requireRole(request, "admin");
        return new Dashboard(shops.applications(), shops.stores(), catalog.categories(), shops.listings());
    }

    @PutMapping(value="/admin/applications/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void review(@PathVariable long id, @RequestBody ShopService.Review body, HttpServletRequest request) {
        service.review(access.requireRole(request, "admin"), id, body);
    }

    @PostMapping(value="/admin/categories", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void category(@RequestBody Category input, HttpServletRequest request) {
        access.requireRole(request, "admin");
        try {
            catalog.addCategory(InputValidator.name(input.name(), 80));
        } catch (DuplicateKeyException ex) {
            throw new BusinessException(HttpStatus.CONFLICT, "分类名称已存在。");
        }
    }

    @PutMapping(value="/admin/shops/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void enable(@PathVariable long id, @RequestBody ShopState input, HttpServletRequest request) {
        access.requireRole(request, "admin");
        if (input.enabled() == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择营业状态。");
        if (shops.enable(id, input.enabled()) == 0) throw new BusinessException(HttpStatus.NOT_FOUND, "店铺不存在。");
    }

    @PutMapping(value="/admin/products/{id}/moderation", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void moderate(@PathVariable long id, @RequestBody Moderation input, HttpServletRequest request) {
        access.requireRole(request, "admin");
        if (input.blocked() == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择监管状态。");
        if (shops.moderate(id, input.blocked()) == 0) throw new BusinessException(HttpStatus.NOT_FOUND, "商品不存在。");
    }
}
