package cn.edu.shoppinglab.conversation;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.conversation.ConversationMapper.*;
import cn.edu.shoppinglab.events.ChangeEvents;
import java.util.List;
import java.util.Objects;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(isolation=Isolation.READ_COMMITTED)
public class ConversationService {
    private final ConversationMapper conversations;
    private final ChangeEvents changes;

    public ConversationService(ConversationMapper conversations, ChangeEvents changes) {
        this.conversations = conversations;
        this.changes = changes;
    }

    public record Send(String channel, Long productId, Long orderId, String content, String requestId) {}
    public record Result(long conversationId) {}

    @Transactional(readOnly=true)
    public List<Summary> list(Actor actor) {
        return conversations.list(actor);
    }

    @Transactional(readOnly=true)
    public long unread(Actor actor) {
        return conversations.unread(actor);
    }

    @Transactional(readOnly=true)
    public List<Message> messages(Actor actor, long id, Long before) {
        if (conversations.find(actor, id) == null) throw missing();
        if (before != null) requireMessage(id, before);
        return conversations.recent(id, before).reversed();
    }

    private Room lock(Actor actor, long id) {
        Room room = conversations.lock(actor, id);
        if (room == null) throw missing();
        return room;
    }

    private void requireMessage(long id, long message) {
        if (!conversations.contains(id, message)) throw missing();
    }

    public Result send(Actor actor, Long id, Send input) {
        // 同一账号并发首发、重试共用发送者锁。先核对旧请求，保留商品下架后的重试结果。
        conversations.lockSender(actor.userId());
        Previous previous = conversations.previous(actor.userId(), input.requestId());
        if (previous != null) {
            boolean targetMatches = id == null ? previous.channel().equals(input.channel())
                    : previous.conversationId() == id;
            if (!targetMatches || !previous.senderRole().equals(actor.role())
                    || !previous.content().equals(input.content())
                    || !Objects.equals(previous.productId(), input.productId())
                    || !Objects.equals(previous.orderId(), input.orderId()))
                throw new BusinessException(HttpStatus.CONFLICT, "该请求号已用于其他消息。");
            if (conversations.find(actor, previous.conversationId()) == null) throw missing();
            return new Result(previous.conversationId());
        }

        Room room;
        String name = null;
        if (id == null) {
            if (!actor.customer()) throw missing();
            Context context = context(actor.userId(), input);
            Long shop = "MERCHANT".equals(input.channel()) ? context.shopId() : null;
            if (context != null) name = context.productName();
            room = conversations.target(actor.userId(), shop);
            if (room == null) {
                conversations.create(actor.userId(), input.channel(), shop);
                room = conversations.target(actor.userId(), shop);
            }
        } else {
            room = lock(actor, id);
        }
        conversations.send(room.conversationId(), actor, input.requestId(), input.content(),
                input.productId(), name, input.orderId());
        if (room.shopId() == null) conversations.status(room.conversationId(), "OPEN");
        changes.messages(room.customerId(), room.shopId());
        return new Result(room.conversationId());
    }

    private Context context(long user, Send input) {
        if ("PLATFORM".equals(input.channel())) {
            if (input.productId() != null) throw invalid("平台咨询只可关联本人订单。");
            if (input.orderId() == null) return null;
        } else if (!"MERCHANT".equals(input.channel()) || (input.productId() == null && input.orderId() == null)) {
            throw invalid("商家咨询请选择商品或本人订单。");
        }
        // 已成交商品使用订单行快照，未成交商品必须仍在公开目录中。
        Context context = input.orderId() == null ? conversations.product(input.productId())
                : conversations.purchase(input.orderId(), user, input.productId());
        if (context == null) throw missing();
        if (context.ownerId() == user)
            throw new BusinessException(HttpStatus.CONFLICT, "不能向自己的店铺发起咨询。");
        return context;
    }

    public void read(Actor actor, long id, long message) {
        Room room = lock(actor, id);
        requireMessage(id, message);
        int updated = actor.customer() ? conversations.readCustomer(id, message) : conversations.readService(id, message);
        if (updated == 1) changes.readMessages(room.customerId(), room.shopId(), actor.customer());
    }

    public void resolve(Actor actor, long id) {
        if (!"ADMIN".equals(actor.role())) throw missing();
        Room room = lock(actor, id);
        if (conversations.status(id, "RESOLVED") == 1) changes.messages(room.customerId(), null);
    }

    static BusinessException invalid(String detail) { return new BusinessException(HttpStatus.BAD_REQUEST, detail); }
    private BusinessException missing() {
        return new BusinessException(HttpStatus.NOT_FOUND, "找不到该会话、消息或关联内容。");
    }
}
