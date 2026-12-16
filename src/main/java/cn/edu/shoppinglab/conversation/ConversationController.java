package cn.edu.shoppinglab.conversation;

import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.conversation.ConversationMapper.*;
import cn.edu.shoppinglab.conversation.ConversationService.Result;
import cn.edu.shoppinglab.conversation.ConversationService.Send;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;
import static cn.edu.shoppinglab.conversation.ConversationService.invalid;

@RestController
@RequestMapping("/api")
public class ConversationController {
    private static final String PATH = "/{scope:me|merchant|admin}/conversations";
    private final SessionAccess access;
    private final MerchantAccess merchant;
    private final ConversationService service;

    public ConversationController(SessionAccess access, MerchantAccess merchant, ConversationService service) {
        this.access = access;
        this.merchant = merchant;
        this.service = service;
    }

    @ModelAttribute
    public void noCache(HttpServletResponse response) { response.setHeader("Cache-Control", "no-store"); }

    private Actor actor(HttpServletRequest request, String scope) {
        return switch (scope) {
            case "me" -> new Actor("CUSTOMER", access.customer(request), null);
            case "merchant" -> {
                var shop = merchant.store(request);
                yield new Actor("MERCHANT", shop.ownerId(), shop.shopId());
            }
            case "admin" -> new Actor("ADMIN", access.requireRole(request, "admin"), null);
            default -> throw invalid("未知的会话入口。");
        };
    }

    @GetMapping(PATH)
    public List<Summary> list(HttpServletRequest request, @PathVariable String scope) {
        return service.list(actor(request, scope));
    }

    @GetMapping(PATH + "/unread")
    public Map<String,Long> unread(HttpServletRequest request, @PathVariable String scope) {
        return Map.of("unreadCount", service.unread(actor(request, scope)));
    }

    @GetMapping(PATH + "/{id}/messages")
    public List<Message> history(HttpServletRequest request, @PathVariable String scope, @PathVariable long id,
                                 @RequestParam(required=false) Long before) {
        return service.messages(actor(request, scope), id, before);
    }

    @PostMapping(value="/me/conversations", consumes="application/json")
    public Result consult(HttpServletRequest request, @RequestBody Map<String,Object> body) {
        return service.send(actor(request, "me"), null, input(body, true));
    }

    @PostMapping(value=PATH + "/{id}/messages", consumes="application/json")
    public Result reply(HttpServletRequest request, @PathVariable String scope, @PathVariable long id,
                        @RequestBody Map<String,Object> body) {
        return service.send(actor(request, scope), id, input(body, false));
    }

    @PutMapping(value=PATH + "/{id}/read", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void read(HttpServletRequest request, @PathVariable String scope, @PathVariable long id,
                     @RequestBody Map<String,Object> body) {
        Actor actor = actor(request, scope);
        if (!body.keySet().equals(Set.of("messageId")) || body.get("messageId") == null)
            throw invalid("请指定已读消息。");
        service.read(actor, id, number(body.get("messageId")));
    }

    @PutMapping(value="/admin/conversations/{id}/resolve", consumes="application/json")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void resolve(HttpServletRequest request, @PathVariable long id, @RequestBody Map<String,Object> body) {
        Actor actor = actor(request, "admin");
        if (!body.isEmpty()) throw invalid("处理完成无需额外参数。");
        service.resolve(actor, id);
    }

    private Send input(Map<String,Object> body, boolean consult) {
        var allowed = consult ? Set.of("channel", "productId", "orderId", "content", "requestId")
                              : Set.of("content", "requestId");
        if (!allowed.containsAll(body.keySet())) throw invalid("请核对消息字段。");
        if (!(body.get("content") instanceof String raw)) throw invalid("请填写文本消息。");
        String text = raw.strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > 1000)
            throw invalid("消息须为 1 至 1000 个字符。");
        String key = body.get("requestId") instanceof String value ? value : "";
        try {
            if (!UUID.fromString(key).toString().equalsIgnoreCase(key)) throw new IllegalArgumentException();
        } catch (IllegalArgumentException ex) {
            throw invalid("请提供有效的消息请求号。");
        }
        return new Send(body.get("channel") instanceof String channel ? channel : null,
                number(body.get("productId")), number(body.get("orderId")), text, key);
    }

    private Long number(Object value) {
        if (value == null) return null;
        if (value instanceof Integer || value instanceof Long) {
            long id = ((Number) value).longValue();
            if (id > 0) return id;
        }
        throw invalid("关联编号须为正整数。");
    }
}
