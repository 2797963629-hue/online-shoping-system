package cn.edu.shoppinglab.conversation;

import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ConversationMapper {
    record Actor(String role, long userId, Long shopId) {
        boolean customer() { return "CUSTOMER".equals(role); }
    }

    record Summary(long conversationId, String channel, Long shopId, String shopName, long customerId,
                   String customerName, long unreadCount, String lastMessage, LocalDateTime updatedAt, String status) {}
    record Message(long messageId, String senderRole, String content, LocalDateTime createdAt,
                   Long productId, String productName, Long orderId) {}
    record Room(long conversationId, long customerId, Long shopId) {}
    record Previous(long conversationId, String channel, String senderRole, String content,
                    Long productId, Long orderId) {}
    record Context(long shopId, long ownerId, String productName) {}

    // 列表、读取和写入共用同一授权条件。店主也可能同时是其他店铺的顾客。
    String ACCESS = """
        ((#{actor.role}='CUSTOMER' AND c.customer_id=#{actor.userId})
         OR (#{actor.role}='MERCHANT' AND c.channel='MERCHANT' AND c.shop_id=#{actor.shopId})
         OR (#{actor.role}='ADMIN' AND c.channel='PLATFORM'))
        """;

    String UNREAD = """
        r.conversation_id=c.conversation_id
        AND r.message_id>IF(#{actor.role}='CUSTOMER',c.customer_read_id,c.service_read_id)
        AND (r.sender_role='CUSTOMER')<>(#{actor.role}='CUSTOMER')
        """;

    // 仅显示角标的页面无需下载会话列表和消息正文。
    @Select("SELECT COUNT(*) FROM support_conversation c JOIN support_message r ON "
            + UNREAD + " WHERE " + ACCESS)
    long unread(@Param("actor") Actor actor);

    @Select("""
        SELECT c.conversation_id,c.channel,c.shop_id,s.shop_name,c.customer_id,u.login_name AS customer_name,
               (SELECT COUNT(*) FROM support_message r WHERE
        """ + UNREAD + """
               ) AS unread_count,
               m.content AS last_message,m.created_at AS updated_at,c.status
        FROM support_conversation c JOIN user_account u ON u.user_id=c.customer_id
        LEFT JOIN shop s ON s.shop_id=c.shop_id
        JOIN support_message m ON m.message_id=(
            SELECT x.message_id FROM support_message x WHERE x.conversation_id=c.conversation_id
            ORDER BY x.message_id DESC LIMIT 1)
        WHERE
        """ + ACCESS + " ORDER BY m.created_at DESC,m.message_id DESC")
    List<Summary> list(@Param("actor") Actor actor);

    String ROOM = """
        SELECT c.conversation_id,c.customer_id,c.shop_id FROM support_conversation c
        WHERE c.conversation_id=#{id} AND
        """ + ACCESS;

    @Select(ROOM)
    Room find(Actor actor, long id);

    @Select(ROOM + " FOR UPDATE")
    Room lock(Actor actor, long id);

    @Select("""
        SELECT message_id,sender_role,content,created_at,product_id,product_name,order_id
        FROM support_message WHERE conversation_id=#{id} AND (#{before} IS NULL OR message_id<#{before})
        ORDER BY message_id DESC LIMIT 50
        """)
    List<Message> recent(long id, Long before);

    @Select("SELECT EXISTS(SELECT 1 FROM support_message WHERE conversation_id=#{id} AND message_id=#{message})")
    boolean contains(long id, long message);

    @Select("SELECT user_id FROM user_account WHERE user_id=#{user} FOR UPDATE")
    long lockSender(long user);

    @Select("""
        SELECT m.conversation_id,c.channel,m.sender_role,m.content,m.product_id,m.order_id
        FROM support_message m JOIN support_conversation c ON c.conversation_id=m.conversation_id
        WHERE m.sender_id=#{user} AND m.request_id=UUID_TO_BIN(#{key})
        """)
    Previous previous(long user, String key);

    @Select("""
        SELECT p.shop_id,s.owner_id,p.product_name FROM v_active_product p
        JOIN shop s ON s.shop_id=p.shop_id WHERE p.product_id=#{product}
        """)
    Context product(long product);

    @Select("""
        SELECT o.shop_id,s.owner_id,i.product_name FROM sales_order o JOIN shop s ON s.shop_id=o.shop_id
        LEFT JOIN order_item i ON i.order_id=o.order_id AND i.product_id=#{product}
        WHERE o.order_id=#{order} AND o.user_id=#{user}
          AND (#{product} IS NULL OR i.product_id IS NOT NULL)
        """)
    Context purchase(long order, long user, Long product);

    @Select("""
        SELECT conversation_id,customer_id,shop_id FROM support_conversation
        WHERE customer_id=#{user} AND shop_id <=> #{shop} FOR UPDATE
        """)
    Room target(long user, Long shop);

    @Insert("INSERT INTO support_conversation(customer_id,channel,shop_id) VALUES(#{user},#{channel},#{shop})")
    void create(long user, String channel, Long shop);

    @Insert("""
        INSERT INTO support_message(conversation_id,sender_id,sender_role,request_id,content,
                                    product_id,product_name,order_id)
        VALUES(#{id},#{actor.userId},#{actor.role},UUID_TO_BIN(#{key}),#{text},#{product},#{name},#{order})
        """)
    void send(long id, Actor actor, String key, String text, Long product, String name, Long order);

    @Update("""
        UPDATE support_conversation SET customer_read_id=#{message}
        WHERE conversation_id=#{id} AND customer_read_id<#{message}
        """)
    int readCustomer(long id, long message);

    @Update("""
        UPDATE support_conversation SET service_read_id=#{message}
        WHERE conversation_id=#{id} AND service_read_id<#{message}
        """)
    int readService(long id, long message);

    @Update("UPDATE support_conversation SET status=#{status} WHERE conversation_id=#{id} AND status<>#{status}")
    int status(long id, String status);
}
