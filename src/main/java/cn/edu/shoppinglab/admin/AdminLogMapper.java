package cn.edu.shoppinglab.admin;

import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface AdminLogMapper {
    enum Action {
        SHOP_PAUSE, SHOP_RESUME, PRODUCT_BLOCK, PRODUCT_UNBLOCK,
        APPLICATION_APPROVE, APPLICATION_REJECT, CATEGORY_CREATE
    }

    record Entry(long logId, LocalDateTime createdAt, long adminId, String loginName, Action actionType,
                 Long shopId, String shopName, Long productId, Long applicationId, Long categoryId,
                 String targetName, String reason) {}

    @Insert("""
        INSERT INTO admin_action_log(admin_id,action_type,shop_id,product_id,application_id,category_id,target_name,reason)
        VALUES(#{admin},#{action},#{shop},#{product},#{application},#{category},#{name},#{reason})
        """)
    void recordAction(long admin, Action action, Long shop, Long product, Long application,
                      Long category, String name, String reason);

    @Select("SELECT COALESCE(MAX(log_id),0) FROM admin_action_log WHERE shop_id=#{shop} AND product_id IS NULL")
    long latestShop(long shop);

    @Select("SELECT COALESCE(MAX(log_id),0) FROM admin_action_log WHERE product_id=#{product}")
    long latestProduct(long product);

    @Select("SELECT COUNT(*) FROM admin_action_log WHERE (#{action} IS NULL OR action_type=#{action})")
    long count(Action action);

    @Select("""
        SELECT l.log_id,l.created_at,l.admin_id,u.login_name,l.action_type,l.shop_id,s.shop_name,
               l.product_id,l.application_id,l.category_id,l.target_name,l.reason
        FROM admin_action_log l JOIN user_account u ON l.admin_id=u.user_id
        LEFT JOIN shop s ON l.shop_id=s.shop_id
        WHERE (#{action} IS NULL OR l.action_type=#{action})
        ORDER BY l.log_id DESC LIMIT #{size} OFFSET #{offset}
        """)
    List<Entry> list(Action action, int size, long offset);
}
