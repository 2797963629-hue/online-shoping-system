package cn.edu.shoppinglab.inventory;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.validation.InputValidator;
import cn.edu.shoppinglab.shop.ShopMapper;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/merchant")
public class InventoryController {
    private final MerchantAccess access;
    private final InventoryService inventory;
    private final InventoryMapper ledger;

    public InventoryController(MerchantAccess access,
                               InventoryService inventory,
                               InventoryMapper ledger) {
        this.access = access;
        this.inventory = inventory;
        this.ledger = ledger;
    }

    @ModelAttribute(value="store", binding=false)
    public ShopMapper.Store currentShop(HttpServletRequest request, HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
        return access.store(request);
    }

    public record Stock(BigDecimal delta, UUID requestId, String reason) {}

    @GetMapping("/stock-logs")
    public List<InventoryMapper.Entry> history(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                                                @RequestParam(name="productId", required=false) Long productId,
                                                @RequestParam(name="before", required=false) Long before) {
        return ledger.history(store.shopId(), productId, before);
    }

    @PostMapping(value="/products/{id}/stock", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void stock(@ModelAttribute(value="store", binding=false) ShopMapper.Store store,
                           @PathVariable("id") long id, @RequestBody Stock input) {
        int delta = InputValidator.integer(input.delta(), "库存调整量必须为非零整数。");
        if (delta == 0) throw new BusinessException(HttpStatus.BAD_REQUEST, "库存调整量必须为非零整数。");
        if (input.requestId() == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "缺少库存请求号。");
        String reason = input.reason() == null ? "" : input.reason().strip();
        if (reason.isBlank()) reason = delta > 0 ? "商品补货" : "库存盘减";
        if (reason.codePointCount(0, reason.length()) > 200)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "原因不能超过 200 字。");
        inventory.adjust(store, id, delta, input.requestId().toString(), reason);
    }
}
