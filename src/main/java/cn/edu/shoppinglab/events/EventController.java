package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import java.io.IOException;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

@RestController
public class EventController {
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final EventStreams streams;

    public EventController(SessionAccess access, MerchantAccess merchant, EventStreams streams) {
        this.access = access;
        this.merchant = merchant;
        this.streams = streams;
    }

    @GetMapping(value="/api/events", produces=MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter subscribe(@RequestParam(name = "scope") String scope, HttpServletRequest request,
                                HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Accel-Buffering", "no");
        if ("catalog".equals(scope)) return streams.open(Audience.CATALOG, null, 0);
        if ("storefront".equals(scope)) {
            long user = access.customer(request);
            requireExpectedUser(request, user);
            return streams.openStorefront(requireSession(request), user);
        }
        var audience = switch (scope) {
            case "customer" -> Audience.customer(access.customer(request));
            case "merchant" -> Audience.merchant(merchant.store(request).shopId());
            case "admin" -> {
                access.requireRole(request, "admin");
                yield Audience.ADMIN;
            }
            default -> throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        };
        long user = SessionAccess.currentUser(request);
        return streams.open(audience, requireSession(request), user);
    }

    private static HttpSession requireSession(HttpServletRequest request) {
        var session = request.getSession(false);
        if (session == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        return session;
    }

    // EventSource 无法设置 X-Expected-User。参数只校验标签页身份，路由始终取自已授权会话。
    private static void requireExpectedUser(HttpServletRequest request, long user) {
        var ids = request.getParameterValues("expectedUserId");
        if (ids == null || ids.length != 1 || !ids[0].matches("[1-9][0-9]{0,18}"))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        try {
            if (Long.parseLong(ids[0]) != user) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        } catch (NumberFormatException overflow) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST);
        }
    }
}
