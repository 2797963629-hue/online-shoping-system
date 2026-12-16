package cn.edu.shoppinglab.common.security;

import cn.edu.shoppinglab.account.AccountMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
public class SessionAccess {
    public static final String USER_ID = "shop.userId";
    private final AccountMapper accounts;

    public SessionAccess(AccountMapper accounts) {
        this.accounts = accounts;
    }

    public long customer(HttpServletRequest request) {
        return requireRole(request, "customer");
    }

    public static long currentUser(HttpServletRequest request) {
        var session = request.getSession(false);
        if (session == null || !(session.getAttribute(USER_ID) instanceof Long id))
            throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        String expected = request.getHeader("X-Expected-User");
        if (expected != null && !expected.equals(id.toString()))
            throw new BusinessException(HttpStatus.FORBIDDEN, "账户已切换，请刷新页面。");
        return id;
    }

    public long requireRole(HttpServletRequest request, String role) {
        var profile = accounts.profile(currentUser(request))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
        if (!accounts.hasRole(profile.userId(), role)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return profile.userId();
    }
}
