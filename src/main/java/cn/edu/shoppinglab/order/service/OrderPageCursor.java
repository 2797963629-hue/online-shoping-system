package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.order.mapper.OrderQueryMapper.Header;
import java.nio.charset.StandardCharsets;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.time.format.ResolverStyle;
import java.util.Base64;
import java.util.Locale;
import org.springframework.http.HttpStatus;

/** 只传递翻页位置，店铺权限始终来自当前会话。保留 DATETIME(6) 的全部精度。 */
final class OrderPageCursor {
    private static final DateTimeFormatter TIME = DateTimeFormatter
            .ofPattern("uuuuMMddHHmmssSSSSSS", Locale.ROOT).withResolverStyle(ResolverStyle.STRICT);

    private OrderPageCursor() {}

    static String encode(Header last, long shop, boolean ready) {
        String text = shop + ":" + (ready ? "S" : "A") + ":" + TIME.format(last.createdAt()) + ":" + last.orderId();
        return Base64.getUrlEncoder().withoutPadding().encodeToString(text.getBytes(StandardCharsets.US_ASCII));
    }

    static Header decode(String token, long shop, boolean ready) {
        if (token == null) return null;
        if (token.length() > 80) throw invalid();
        try {
            String[] parts = new String(Base64.getUrlDecoder().decode(token), StandardCharsets.US_ASCII).split(":", -1);
            if (parts.length != 4) throw invalid();
            var header = new Header(Long.parseLong(parts[3]), LocalDateTime.parse(parts[2], TIME));
            // 回编同时校验店铺、筛选范围和编码格式，拒绝跨店或切换筛选后复用游标。
            if (header.orderId() < 1 || header.createdAt().getYear() < 1000 || !encode(header, shop, ready).equals(token))
                throw invalid();
            return header;
        } catch (IllegalArgumentException | DateTimeParseException ex) {
            throw invalid();
        }
    }

    private static BusinessException invalid() {
        return new BusinessException(HttpStatus.BAD_REQUEST, "订单游标无效，请回到最新订单。");
    }
}
