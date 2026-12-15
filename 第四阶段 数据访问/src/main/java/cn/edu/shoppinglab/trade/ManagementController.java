package cn.edu.shoppinglab.trade;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/merchant")
public class ManagementController {
    private final MerchantAccess access;
    private final ManagementMapper catalog;

    public ManagementController(MerchantAccess access, ManagementMapper catalog) {
        this.access = access;
        this.catalog = catalog;
    }

    @ModelAttribute(value="store", binding=false)
    public ShopMapper.Store currentShop(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        return access.store(request);
    }

    public record Catalog(ShopMapper.Store shop, List<ManagementMapper.Category> categories,
                          List<ManagementMapper.Item> products) {}

    public record Product(String productName, Long categoryId, BigDecimal unitPrice) {}
    public record Stock(BigDecimal delta) {}
    public record Visibility(Boolean active) {}

    @GetMapping("/catalog")
    public Catalog catalog(@ModelAttribute(value="store", binding=false) ShopMapper.Store store) {
        return new Catalog(store, catalog.categories(), catalog.products(store.shopId()));
    }

    @GetMapping("/orders")
    public List<ManagementMapper.Sale> sales(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                                             @RequestParam(required=false) Long orderId) {
        return catalog.sales(store.shopId(), orderId);
    }

    @PostMapping(value="/products", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void create(@ModelAttribute(value="store", binding=false) ShopMapper.Store store, @RequestBody Product input) {
        save(store.shopId(), null, input);
    }

    @PutMapping(value="/products/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable long id, @RequestBody Product input) {
        save(store.shopId(), id, input);
    }

    private void save(long shopId, Long id, Product input) {
        String name = ShopInput.name(input.productName(), 120);
        BigDecimal price = ShopInput.price(input.unitPrice());
        if (input.categoryId() == null || input.categoryId() < 1 || input.categoryId() > 4294967295L)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择有效分类。");
        try {
            if (id == null) catalog.add(shopId, name, input.categoryId(), price);
            else checkProduct(shopId, id, catalog.edit(shopId, id, name, input.categoryId(), price));
        } catch (DataIntegrityViolationException ex) {
            throw new ShopInput(HttpStatus.BAD_REQUEST, "商品未保存，请检查分类是否有效。");
        }
    }

    private void checkProduct(long shopId, long id, int changed) {
        if (changed == 0 && !catalog.exists(shopId, id)) throw new ShopInput(HttpStatus.NOT_FOUND, "商品不存在。");
    }

    @PutMapping(value="/products/{id}/visibility", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void visibility(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable long id, @RequestBody Visibility input) {
        if (input.active() == null) throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择上下架状态。");
        checkProduct(store.shopId(), id, catalog.publish(store.shopId(), id, input.active()));
    }

    @PostMapping(value="/products/{id}/stock", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void stock(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable long id, @RequestBody Stock input) {
        int delta = ShopInput.integer(input.delta(), "库存调整量必须为非零整数。");
        if (delta == 0) throw new ShopInput(HttpStatus.BAD_REQUEST, "库存调整量必须为非零整数。");
        int changed = catalog.adjustStock(store.shopId(), id, delta);
        checkProduct(store.shopId(), id, changed);
        if (changed == 0) throw new ShopInput(HttpStatus.CONFLICT, "调整后的库存超出允许范围。");
    }
}
