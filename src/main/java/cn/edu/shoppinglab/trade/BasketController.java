package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.math.BigDecimal;
import java.util.List;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/me")
public class BasketController {
    private final SessionAccess access;
    private final BasketMapper basket;

    public BasketController(SessionAccess access, BasketMapper basket) {
        this.access = access;
        this.basket = basket;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    private long customer(HttpServletRequest request) {
        long user = access.requireRole(request, "customer");
        String expected = request.getHeader("X-Expected-User");
        if (expected != null && !expected.equals(Long.toString(user)))
            throw new ShopInput(HttpStatus.FORBIDDEN, "账户已切换，请刷新页面。");
        return user;
    }

    public record Delivery(String recipient, String phone, String location, Long revision) {}
    public record Quantity(BigDecimal quantity, BigDecimal previous) {}

    @GetMapping("/addresses")
    public List<BasketMapper.Address> addresses(HttpServletRequest request) {
        return basket.addresses(customer(request));
    }

    @PostMapping(value="/addresses", consumes="application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public void create(HttpServletRequest request, @RequestBody Delivery input) {
        save(customer(request), null, input);
    }

    @PutMapping(value="/addresses/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void edit(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Delivery input) {
        save(customer(request), id, input);
    }

    private void save(long user, Long id, Delivery input) {
        String name = ShopInput.name(input.recipient(), 50);
        String phone = input.phone() == null ? "" : input.phone().strip();
        if (!phone.matches("[+]?[0-9]{7,20}"))
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请填写 7 至 20 位联系电话，可带国际区号。");
        String location = ShopInput.name(input.location(), 250);
        if (id == null) basket.addAddress(user, name, phone, location);
        else if (input.revision() == null || basket.editAddress(user,id,input.revision(),name,phone,location) != 1)
            throw stale();
    }

    @DeleteMapping("/addresses/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void delete(HttpServletRequest request, @PathVariable("id") long id, @RequestParam("revision") long revision) {
        if (basket.deleteAddress(customer(request), id, revision) != 1) throw stale();
    }

    @GetMapping("/cart")
    public List<BasketMapper.Item> cart(HttpServletRequest request) {
        return basket.cart(customer(request));
    }

    private int quantity(BigDecimal input) {
        String message = "购物车中每件商品的数量应为 1 至 9999 的整数。";
        int value = ShopInput.integer(input, message);
        if (value < 1 || value > 9999) throw new ShopInput(HttpStatus.BAD_REQUEST, message);
        return value;
    }

    @PostMapping(value="/cart/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void add(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Quantity input) {
        long user = customer(request);
        if (!basket.canAdd(user, id)) throw new ShopInput(HttpStatus.CONFLICT, "该商品已下架或属于自己的店铺。");
        try { basket.add(user, id, quantity(input.quantity())); }
        catch (DataIntegrityViolationException ex) {
            throw new ShopInput(HttpStatus.CONFLICT, "加入失败，请检查购物车数量是否超过 9999 件。");
        }
    }

    @PutMapping(value="/cart/{id}", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void set(HttpServletRequest request, @PathVariable("id") long id, @RequestBody Quantity input) {
        if (basket.set(customer(request),id,quantity(input.quantity()),quantity(input.previous())) != 1) throw stale();
    }

    @DeleteMapping("/cart/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void remove(HttpServletRequest request, @PathVariable("id") long id, @RequestParam("quantity") int qty) {
        if (basket.remove(customer(request),id,qty) != 1) throw stale();
    }

    private ShopInput stale() {
        return new ShopInput(HttpStatus.CONFLICT, "记录已变更或不存在，请刷新页面后重试。");
    }
}
