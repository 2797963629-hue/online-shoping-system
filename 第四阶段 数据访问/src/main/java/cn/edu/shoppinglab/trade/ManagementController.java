package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/admin")
public class ManagementController {
    private final SessionAccess access;
    private final ManagementMapper catalog;

    public ManagementController(SessionAccess access, ManagementMapper catalog) {
        this.access = access;
        this.catalog = catalog;
    }

    @ModelAttribute
    public void requireAdmin(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        access.requireRole(request, "admin");
    }

    public record Catalog(List<ManagementMapper.Category> categories, List<ManagementMapper.Item> products) {}
    public record Category(String name) {}
    public record Product(String productName, Long categoryId, BigDecimal unitPrice) {}
    public record Stock(BigDecimal delta) {}
    public record Visibility(Boolean active) {}

    @GetMapping("/catalog")
    public Catalog catalog() {
        return new Catalog(catalog.categories(), catalog.products());
    }

    @PostMapping(value="/categories", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void category(@RequestBody Category input) {
        try {
            catalog.addCategory(ShopInput.name(input.name(), 80));
        } catch (DuplicateKeyException ex) {
            throw new ShopInput(HttpStatus.CONFLICT, "分类名称已存在。");
        }
    }

    @PostMapping(value="/products", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void create(@RequestBody Product input) {
        save(null, input);
    }

    @PutMapping(value="/products/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(@PathVariable long id, @RequestBody Product input) {
        save(id, input);
    }

    private void save(Long id, Product input) {
        String name = ShopInput.name(input.productName(), 120);
        BigDecimal price = ShopInput.price(input.unitPrice());
        if (input.categoryId() == null || input.categoryId() < 1 || input.categoryId() > 4294967295L)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择有效分类。");
        try {
            if (id == null) catalog.add(name, input.categoryId(), price);
            else checkProduct(id, catalog.edit(id, name, input.categoryId(), price));
        } catch (DataIntegrityViolationException ex) {
            throw new ShopInput(HttpStatus.BAD_REQUEST, "商品未保存，请检查分类是否有效。");
        }
    }

    private void checkProduct(long id, int changed) {
        if (changed == 0 && !catalog.exists(id)) throw new ShopInput(HttpStatus.NOT_FOUND, "商品不存在。");
    }

    @PutMapping(value="/products/{id}/visibility", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void visibility(@PathVariable long id, @RequestBody Visibility input) {
        if (input.active() == null) throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择上下架状态。");
        checkProduct(id, catalog.publish(id, input.active()));
    }

    @PostMapping(value="/products/{id}/stock", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void stock(@PathVariable long id, @RequestBody Stock input) {
        int delta = ShopInput.integer(input.delta(), "库存调整量必须为非零整数。");
        if (delta == 0) throw new ShopInput(HttpStatus.BAD_REQUEST, "库存调整量必须为非零整数。");
        int changed = catalog.adjustStock(id, delta);
        checkProduct(id, changed);
        if (changed == 0) throw new ShopInput(HttpStatus.CONFLICT, "调整后的库存超出允许范围。");
    }
}
