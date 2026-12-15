package cn.edu.shoppinglab.trade;

import java.time.LocalDateTime;
import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ShopMapper {
    record Store(long shopId, long ownerId, String shopName, String introduction, int enabled, String loginName) {}
    record Application(long applicationId, long applicantId, String loginName, String shopName,
                       String introduction, String status, LocalDateTime requestedAt, String rejectionReason) {}
    record Listing(long productId, String productName, String shopName, int blocked) {}

    String STORES = """
        SELECT s.shop_id, s.owner_id, s.shop_name, s.introduction, s.enabled, u.login_name
        FROM shop s JOIN user_account u ON u.user_id=s.owner_id
        JOIN user_role r ON r.user_id=u.user_id AND r.role_code='merchant'
        """;
    String APPLICATIONS = """
        SELECT a.application_id,a.applicant_id,u.login_name,a.shop_name,a.introduction,
               a.status,a.requested_at,a.rejection_reason
        FROM shop_application a JOIN user_account u ON u.user_id=a.applicant_id
        """;

    @Select(STORES + " WHERE s.owner_id=#{owner}")
    Store owned(long owner);

    @Select(STORES + " ORDER BY s.shop_id")
    List<Store> stores();

    @Select(APPLICATIONS + " WHERE a.applicant_id=#{user} ORDER BY a.application_id DESC LIMIT 1")
    Application latest(long user);

    @Select(APPLICATIONS + " ORDER BY (a.status='PENDING') DESC,a.application_id DESC")
    List<Application> applications();

    @Select(APPLICATIONS + " WHERE a.application_id=#{id} FOR UPDATE")
    Application lockApplication(long id);

    @Select("SELECT user_id FROM user_account WHERE user_id=#{user} FOR UPDATE")
    long lockApplicant(long user);

    @Select("SELECT EXISTS(SELECT 1 FROM shop WHERE shop_name=#{name})")
    boolean nameTaken(String name);

    @Select("SELECT EXISTS(SELECT 1 FROM shop_application WHERE applicant_id=#{user} AND request_id=UUID_TO_BIN(#{token}))")
    boolean submitted(long user, String token);

    @Insert("""
        INSERT INTO shop_application(applicant_id,request_id,shop_name,introduction)
        VALUES(#{user},UUID_TO_BIN(#{token}),#{name},#{intro})
        """)
    void apply(long user, String token, String name, String intro);

    @Insert("INSERT INTO shop(owner_id,shop_name,introduction) VALUES(#{applicantId},#{shopName},#{introduction})")
    void create(Application application);

    @Insert("INSERT INTO user_role(user_id,role_code) VALUES(#{user},'merchant')")
    void grantMerchant(long user);

    @Update("""
        UPDATE shop_application SET status=#{status}, reviewed_by=#{admin},
            reviewed_at=CURRENT_TIMESTAMP(6), rejection_reason=#{reason} WHERE application_id=#{id}
        """)
    void review(long id, long admin, String status, String reason);

    @Select("""
        SELECT p.product_id,p.product_name,s.shop_name,p.blocked FROM product p
        JOIN shop s ON s.shop_id=p.shop_id ORDER BY p.product_id
        """)
    List<Listing> listings();

    @Update("UPDATE product SET blocked=#{blocked} WHERE product_id=#{id}")
    int moderate(long id, boolean blocked);

    @Update("UPDATE shop SET enabled=#{enabled} WHERE shop_id=#{id}")
    int enable(long id, boolean enabled);
}
