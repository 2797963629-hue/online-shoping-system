package cn.edu.shoppinglab.trade;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import cn.edu.shoppinglab.product.ProductImage;
import org.springframework.http.ResponseEntity;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/merchant")
public class ManagementController {
    private final MerchantAccess access;
    private final ManagementMapper catalog;

    private final InventoryService inventory;
    private final InventoryMapper ledger;
    private final OrderQuery orders;

    public ManagementController(MerchantAccess access, ManagementMapper catalog,
                                InventoryService inventory, InventoryMapper ledger, OrderQuery orders) {
        this.orders = orders;
        this.inventory = inventory;
        this.ledger = ledger;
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

    public record Product(String productName, Long categoryId, BigDecimal unitPrice, Long editVersion, String imageData) {}
    public record Stock(BigDecimal delta, UUID requestId, String reason) {}
    public record Visibility(Boolean active) {}

    @GetMapping("/catalog")
    public Catalog catalog(@ModelAttribute(value="store", binding=false) ShopMapper.Store store) {
        return new Catalog(store, catalog.categories(), catalog.products(store.shopId()));
    }

    @GetMapping("/products/{id}/image")
    public ResponseEntity<byte[]> image(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                                        @PathVariable("id") long id) {
        return ProductImage.response(catalog.image(store.shopId(), id));
    }

    @GetMapping("/stock-logs")
    public List<InventoryMapper.Entry> history(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                                                @RequestParam(name="productId", required=false) Long productId,
                                                @RequestParam(name="before", required=false) Long before) {
        return ledger.history(store.shopId(), productId, before);
    }

    @GetMapping("/orders")
    public List<OrderQuery.Order> sales(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                                             @RequestParam(name="orderId", required=false) Long orderId) {
        return orders.orders(null, store.shopId(), orderId, null);
    }

    @PostMapping(value="/products", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void create(@ModelAttribute(value="store", binding=false) ShopMapper.Store store, @RequestBody Product input) {
        save(store.shopId(), null, input);
    }

    @PutMapping(value="/products/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable("id") long id, @RequestBody Product input) {
        save(store.shopId(), id, input);
    }

    private void save(long shopId, Long id, Product input) {
        String name = ShopInput.name(input.productName(), 120);
        BigDecimal price = ShopInput.price(input.unitPrice());
        if (input.categoryId() == null || input.categoryId() < 1 || input.categoryId() > 4294967295L)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择有效分类。");
        if (id != null && (input.editVersion() == null || input.editVersion() < 0))
            throw new ShopInput(HttpStatus.BAD_REQUEST, "缺少有效的商品版本，请刷新。");
        byte[] image;
        try {
            image = ProductImage.decode(input.imageData());
        } catch (java.io.IOException | IllegalArgumentException ex) {
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请上传有效的 JPG 或 PNG，限 2 MB、单边 4096 像素、总计 1200 万像素以内。");
        }
        try {
            if (id == null) catalog.add(shopId, name, input.categoryId(), price, image);
            else if (catalog.edit(shopId, id, name, input.categoryId(), price,
                                  input.editVersion(), input.imageData() != null, image) == 0) {
                checkProduct(shopId, id, 0);
                throw new ShopInput(HttpStatus.CONFLICT, "商品已被其他页面修改。请重新读取最新资料，核对后再编辑。");
            }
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
                           @PathVariable("id") long id, @RequestBody Visibility input) {
        if (input.active() == null) throw new ShopInput(HttpStatus.BAD_REQUEST, "请选择上下架状态。");
        checkProduct(store.shopId(), id, catalog.publish(store.shopId(), id, input.active()));
    }

    @PostMapping(value="/products/{id}/stock", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void stock(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable("id") long id, @RequestBody Stock input) {
        int delta = ShopInput.integer(input.delta(), "库存调整量必须为非零整数。");
        if (delta == 0) throw new ShopInput(HttpStatus.BAD_REQUEST, "库存调整量必须为非零整数。");
        if (input.requestId() == null) throw new ShopInput(HttpStatus.BAD_REQUEST, "缺少库存请求号。");
        String reason = input.reason() == null ? "" : input.reason().strip();
        if (reason.isBlank()) reason = delta > 0 ? "商品补货" : "库存盘减";
        if (reason.codePointCount(0, reason.length()) > 200)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "原因不能超过 200 字。");
        inventory.adjust(store, id, delta, input.requestId().toString(), reason);
    }
}
