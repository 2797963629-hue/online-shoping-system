package cn.edu.shoppinglab.account;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

@Component
public class SessionAccess {
    static final String USER_ID = "shop.userId";
    private final AccountMapper accounts;

    public SessionAccess(AccountMapper accounts) {
        this.accounts = accounts;
    }

    static long currentUser(HttpServletRequest request) {
        var session = request.getSession(false);
        if (session != null && session.getAttribute(USER_ID) instanceof Long id) return id;
        throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
    }

    public long requireRole(HttpServletRequest request, String role) {
        var profile = accounts.profile(currentUser(request))
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.UNAUTHORIZED));
        if (!accounts.hasRole(profile.userId(), role)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        return profile.userId();
    }
}
