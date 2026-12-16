package cn.edu.shoppinglab.cart;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.common.validation.InputValidator;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/me")
public class CartController {
    private final ChangeEvents changes;
    private final SessionAccess access;
    private final CartMapper cartMapper;

    public CartController(SessionAccess access,
                          CartMapper cartMapper, ChangeEvents changes) {
        this.changes = changes;
        this.access = access;
        this.cartMapper = cartMapper;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    public record Quantity(BigDecimal quantity, BigDecimal previous) {}

    @GetMapping("/cart")
    public List<CartMapper.Item> cart(HttpServletRequest request) {
        return cartMapper.cart(access.customer(request));
    }

    private int quantity(BigDecimal input) {
        String message = "购物车中每件商品的数量应为 1 至 9999 的整数。";
        int value = InputValidator.integer(input, message);
        if (value < 1 || value > 9999) throw new BusinessException(HttpStatus.BAD_REQUEST, message);
        return value;
    }

    @PostMapping(value="/cart/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void add(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Quantity input) {
        long user = access.customer(request);
        if (!cartMapper.canAdd(user, id)) throw new BusinessException(HttpStatus.CONFLICT, "该商品已下架或属于自己的店铺。");
        try { cartMapper.add(user, id, quantity(input.quantity())); }
        catch (DataIntegrityViolationException ex) {
            throw new BusinessException(HttpStatus.CONFLICT, "加入失败，请检查购物车数量是否超过 9999 件。");
        }
        changes.cart(user);
    }

    @PutMapping(value="/cart/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void set(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Quantity input) {
        long user = access.customer(request);
        int next = quantity(input.quantity()), previous = quantity(input.previous());
        if (cartMapper.set(user, id, next, previous) != 1) throw stale();
        if (next != previous) changes.cart(user);
    }

    @DeleteMapping("/cart/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void remove(HttpServletRequest request, @PathVariable("id") long id, @RequestParam("quantity") int qty) {
        long user = access.customer(request);
        if (cartMapper.remove(user,id,qty) != 1) throw stale();
        changes.cart(user);
    }

    private BusinessException stale() {
        return new BusinessException(HttpStatus.CONFLICT, "记录已变更或不存在，请刷新页面后重试。");
    }
}
