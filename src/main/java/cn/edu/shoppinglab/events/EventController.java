package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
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
    public SseEmitter subscribe(@RequestParam String scope, HttpServletRequest request,
                                HttpServletResponse response) throws IOException {
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Accel-Buffering", "no");
        if ("catalog".equals(scope)) return streams.open(Audience.CATALOG, null, 0);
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
        var session = request.getSession(false);
        if (session == null) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        return streams.open(audience, session, user);
    }
}
