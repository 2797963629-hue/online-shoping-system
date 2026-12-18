package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.category.CategoryMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.validation.InputValidator;
import cn.edu.shoppinglab.shop.ShopMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/merchant")
public class MerchantProductController {
    private final ChangeEvents changes;
    private final MerchantAccess access;
    private final MerchantProductMapper catalog;
    private final CategoryMapper categories;

    public MerchantProductController(MerchantAccess access,
                                     MerchantProductMapper catalog,
                                     CategoryMapper categories, ChangeEvents changes) {
        this.changes = changes;
        this.access = access;
        this.catalog = catalog;
        this.categories = categories;
    }

    @ModelAttribute(value="store", binding=false)
    public ShopMapper.Store currentShop(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        return access.store(request);
    }

    public record Catalog(ShopMapper.Store shop, List<CategoryMapper.Category> categories,
                          List<MerchantProductMapper.Item> products, String pauseReason) {}

    public record Page(List<MerchantProductMapper.Item> items, long total, int page, int pageSize) {}
    public record Product(String productName, Long categoryId, BigDecimal unitPrice, Long editVersion, String imageData,
                          Object description, Object specifications) {}
    public record Visibility(Boolean active) {}

    @GetMapping("/catalog")
    public Catalog catalog(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @RequestParam(defaultValue="true") boolean includeProducts) {
        return new Catalog(store, categories.categories(), includeProducts ? catalog.products(store.shopId()) : List.of(),
                store.enabled() == 0 ? catalog.pauseReason(store.shopId()) : null);
    }

    @GetMapping("/products/page")
    @Transactional(readOnly=true, isolation=Isolation.REPEATABLE_READ)
    public Page page(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                     @RequestParam(required=false) String page, @RequestParam(required=false) String pageSize,
                     @RequestParam(defaultValue="") String keyword, @RequestParam(defaultValue="") String state) {
        int number = page == null ? 1 : positive(page, Integer.MAX_VALUE);
        int size = pageSize == null ? 20 : positive(pageSize, 100);
        ProductStatus status = switch (state) {
            case "" -> null;
            case "OFF_SHELF" -> ProductStatus.INACTIVE;
            case "SOLD_OUT", "ON_SALE", "BLOCKED" -> ProductStatus.valueOf(state);
            default -> throw new BusinessException(HttpStatus.BAD_REQUEST, "不支持该商品状态。");
        };
        var filter = new MerchantProductMapper.Filter(store.shopId(), keyword.strip(), status);
        long offset = (number - 1L) * size;
        long total = catalog.count(filter);
        return new Page(offset >= total ? List.of() : catalog.page(filter, size, offset), total, number, size);
    }

    private static int positive(String value, int max) {
        long number = value.matches("[0-9]{1,10}") ? Long.parseLong(value) : 0;
        if (number < 1 || number > max)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "页码须为正整数，每页可显示 1 至 100 件商品。");
        return (int) number;
    }

    @GetMapping("/products/{id}/image")
    public ResponseEntity<byte[]> image(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                                        @PathVariable("id") long id) {
        return ProductImage.response(catalog.image(store.shopId(), id));
    }

    @PostMapping(value="/products", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void create(@ModelAttribute(value="store", binding=false) ShopMapper.Store store, @RequestBody Product input) {
        save(store.shopId(), null, input);
    }

    @Transactional
    @PutMapping(value="/products/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable("id") long id, @RequestBody Product input) {
        save(store.shopId(), id, input);
    }

    // 保留原文，拒绝把数字或布尔值自动转为字符串。旧客户端未传的字段在编辑时保持不变。
    private static String text(Object input, int max, String label) {
        if (input == null) return null;
        if (!(input instanceof String value) || value.codePointCount(0, value.length()) > max)
            throw new BusinessException(HttpStatus.BAD_REQUEST, label + "应为不超过 " + max + " 字的纯文本。");
        return value;
    }

    private void save(long shopId, Long id, Product input) {
        String name = InputValidator.name(input.productName(), 120);
        BigDecimal price = InputValidator.price(input.unitPrice());
        String description = text(input.description(), 2000, "商品描述");
        String specifications = text(input.specifications(), 500, "商品规格");
        if (input.categoryId() == null || input.categoryId() < 1 || input.categoryId() > 4294967295L)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择有效分类。");
        if (id != null && (input.editVersion() == null || input.editVersion() < 0))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "缺少有效的商品版本，请刷新。");
        byte[] image;
        try {
            image = ProductImage.decode(input.imageData());
        } catch (java.io.IOException | IllegalArgumentException ex) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请上传有效的 JPG 或 PNG，限 2 MB、单边 4096 像素、总计 1200 万像素以内。");
        }
        try {
            if (id == null) catalog.add(shopId, name, input.categoryId(), price, image, description, specifications);
            else if (catalog.edit(shopId, id, name, input.categoryId(), price,
                                  input.editVersion(), input.imageData() != null, image, description, specifications) == 0) {
                checkProduct(shopId, id, 0);
                throw new BusinessException(HttpStatus.CONFLICT, "商品已被其他页面修改。请重新读取最新资料，核对后再编辑。");
            }
            if (id == null) changes.draft(shopId);
            else changes.product(shopId, id, ChangeEvents.ProductChange.EDITED);
        } catch (DataIntegrityViolationException ex) {
            throw new BusinessException(HttpStatus.BAD_REQUEST, "商品未保存，请检查分类是否有效。");
        }
    }

    private void checkProduct(long shopId, long id, int changed) {
        if (changed == 0 && !catalog.exists(shopId, id)) throw new BusinessException(HttpStatus.NOT_FOUND, "商品不存在。");
    }

    @Transactional
    @PutMapping(value="/products/{id}/visibility", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void visibility(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable("id") long id, @RequestBody Visibility input) {
        if (input.active() == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择上下架状态。");
        int changed = catalog.publish(store.shopId(), id, input.active());
        checkProduct(store.shopId(), id, changed);
        if (changed == 1) changes.product(store.shopId(), id, ChangeEvents.ProductChange.VISIBILITY);
    }
}
