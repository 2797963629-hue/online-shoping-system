package cn.edu.shoppinglab.shipment;

import org.apache.ibatis.annotations.*;

@Mapper
public interface ShipmentMapper {
    @Select("SELECT tracking_no FROM shipment WHERE order_id=#{id}")
    String tracking(long id);

    @Insert("INSERT INTO shipment(order_id,tracking_no) VALUES(#{id},#{number})")
    void ship(long id, String number);
}
