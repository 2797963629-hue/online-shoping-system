package cn.edu.shoppinglab.trade;

import cn.edu.shoppinglab.account.SessionAccess;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;

@Component
public class MerchantAccess {
    private final SessionAccess access;
    private final ShopMapper shops;

    public MerchantAccess(SessionAccess access, ShopMapper shops) {
        this.access = access;
        this.shops = shops;
    }

    public ShopMapper.Store store(HttpServletRequest request) {
        long user = access.requireRole(request, "merchant");
        var store = shops.owned(user);
        if (store == null) throw new ShopInput(HttpStatus.FORBIDDEN, "当前账号没有店铺。");
        return store;
    }
}
