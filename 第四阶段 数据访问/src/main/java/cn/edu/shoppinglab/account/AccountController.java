package cn.edu.shoppinglab.account;

import java.util.List;
import cn.edu.shoppinglab.trade.OrderQuery;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;

import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api")
public class AccountController {

    private final AccountService accounts;

    private final OrderQuery orders;

    public AccountController(AccountService accounts, OrderQuery orders) {
        this.orders = orders;
        this.accounts = accounts;
    }

    public record Login(String loginName, String password) {}

    @ModelAttribute
    public void disableCaching(HttpServletResponse response) {
        response.setHeader("Cache-Control", "no-store");
    }

    @PostMapping(value = "/session", consumes = "application/json")
    public AccountMapper.Profile login(@RequestBody Login login, HttpServletRequest request) {
        var account = accounts.authenticate(login.loginName(), login.password())
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
        return startSession(account, request);
    }

    @PostMapping(value = "/accounts", consumes = "application/json")
    @ResponseStatus(HttpStatus.CREATED)
    public AccountMapper.Profile register(@RequestBody Login login, HttpServletRequest request) {
        return startSession(accounts.register(login.loginName(), login.password()), request);
    }

    private AccountMapper.Profile startSession(AccountMapper.Profile account, HttpServletRequest request) {
        HttpSession previous = request.getSession(false);
        if (previous != null) previous.invalidate();
        request.getSession(true).setAttribute(SessionAccess.USER_ID, account.userId());
        return account;
    }

    @DeleteMapping("/session")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void logout(HttpServletRequest request) {
        HttpSession session = request.getSession(false);
        if (session != null) session.invalidate();
    }

    @GetMapping("/me")
    public AccountMapper.Profile profile(HttpServletRequest request) {
        return accounts.profile(SessionAccess.currentUser(request))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
    }

    @GetMapping("/me/orders")
    public List<OrderQuery.Order> orders(HttpServletRequest request,
                                         @RequestParam(name="orderId", required=false) Long orderId,
                                         @RequestParam(name="groupId", required=false) Long groupId) {
        return orders.orders(SessionAccess.currentUser(request), null, orderId, groupId);
    }
}
