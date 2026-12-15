package cn.edu.shoppinglab.refund;

import java.time.LocalDateTime;
import org.apache.ibatis.annotations.*;

@Mapper
public interface ReturnAddressMapper {
    record Address(String recipient, String phone, String location, LocalDateTime updatedAt) {
        String snapshot() {
            return recipient + "　" + phone + "　" + location;
        }
    }

    @Select("SELECT recipient,phone,location,updated_at FROM shop_return_address WHERE shop_id=#{shop}")
    Address get(long shop);

    @Select("SELECT recipient,phone,location,updated_at FROM shop_return_address WHERE shop_id=#{shop} FOR SHARE")
    Address snapshot(long shop);

    @Insert("""
        INSERT INTO shop_return_address(shop_id,recipient,phone,location)
        VALUES(#{shop},#{recipient},#{phone},#{location}) AS incoming
        ON DUPLICATE KEY UPDATE recipient=incoming.recipient,phone=incoming.phone,location=incoming.location
        """)
    void save(long shop, String recipient, String phone, String location);
}
