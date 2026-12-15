package cn.edu.shoppinglab.account;

import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface AccountMapper {
    record Profile(long userId, String loginName, String roleCode) {}
    record Credentials(long userId, String passwordHash) {}
    record Order(long orderId, LocalDateTime createdAt, String productName,
                 int quantity, BigDecimal salePrice, BigDecimal orderAmount, String shopName,
                 String refundStatus, String refundReason, String rejectionReason, BigDecimal refundAmount) {}

    @Select("SELECT user_id, password_hash FROM user_account WHERE login_name = #{login}")
    Optional<Credentials> credentials(String login);

    @Insert("INSERT INTO user_account(login_name, password_hash, role_code) VALUES(#{login}, #{hash}, 'customer')")
    void createCustomer(String login, String hash);

    @Insert("INSERT INTO user_role(user_id,role_code) VALUES(#{user},'customer')")
    void grantCustomer(long user);

    @Select("SELECT EXISTS(SELECT 1 FROM user_role WHERE user_id=#{user} AND role_code=#{role})")
    boolean hasRole(long user, String role);

    @Select("SELECT user_id, login_name, role_code FROM user_account WHERE user_id=LAST_INSERT_ID()")
    Profile createdProfile();

    @Select("SELECT user_id, login_name, role_code FROM user_account WHERE user_id = #{id}")
    Optional<Profile> profile(long id);

    @Select("""
            SELECT d.order_id, d.created_at, d.product_name, d.quantity, d.sale_price, d.order_amount, d.shop_name,
                   r.status AS refund_status, r.reason AS refund_reason, r.rejection_reason, r.refund_amount
            FROM v_order_detail d LEFT JOIN order_refund r ON r.order_id=d.order_id
            WHERE d.user_id = #{id} AND (#{orderId} IS NULL OR d.order_id=#{orderId})
            ORDER BY d.created_at DESC, d.order_id DESC
            """)
    List<Order> orders(long id, Long orderId);
}
