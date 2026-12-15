package cn.edu.shoppinglab.address;

import java.util.List;
import org.apache.ibatis.annotations.*;

@Mapper
public interface AddressMapper {
    record Address(long addressId, String recipient, String phone, String location, long revision) {}

    @Select("""
        SELECT address_id,recipient,phone,location,revision FROM user_address
        WHERE user_id=#{user} ORDER BY address_id DESC
        """)
    List<Address> addresses(long user);

    @Select("""
        SELECT address_id,recipient,phone,location,revision FROM user_address
        WHERE user_id=#{user} AND address_id=#{id} FOR SHARE
        """)
    Address lockAddress(long user, long id);

    @Insert("""
        INSERT INTO user_address(user_id,recipient,phone,location) VALUES(#{user},#{name},#{phone},#{location})
        """)
    void addAddress(long user, String name, String phone, String location);

    @Update("""
        UPDATE user_address SET recipient=#{name},phone=#{phone},location=#{location},revision=revision+1
        WHERE user_id=#{user} AND address_id=#{id} AND revision=#{revision}
        """)
    int editAddress(long user, long id, long revision, String name, String phone, String location);

    @Delete("DELETE FROM user_address WHERE user_id=#{user} AND address_id=#{id} AND revision=#{revision}")
    int deleteAddress(long user, long id, long revision);
}
