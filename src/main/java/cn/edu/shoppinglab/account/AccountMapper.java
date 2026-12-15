package cn.edu.shoppinglab.account;

import java.util.Optional;

import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;

@Mapper
public interface AccountMapper {
    record Profile(long userId, String loginName, String roleCode) {}
    record Credentials(long userId, String passwordHash) {}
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
}
