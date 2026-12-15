package cn.edu.shoppinglab.common.validation;

import cn.edu.shoppinglab.common.exception.BusinessException;
import java.math.BigDecimal;
import org.springframework.http.HttpStatus;

public final class InputValidator {
    private InputValidator() {}

    public static BigDecimal price(BigDecimal value) {
        if (value == null || value.signum() < 0 || value.compareTo(new BigDecimal("9999999999.99")) > 0
                || value.stripTrailingZeros().scale() > 2)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请输入有效单价，最多保留两位小数。");
        return value;
    }

    public static int integer(BigDecimal value, String message) {
        if (value != null) {
            try { return value.intValueExact(); }
            catch (ArithmeticException ignored) { }
        }
        throw new BusinessException(HttpStatus.BAD_REQUEST, message);
    }

    public static String name(String value, int limit) {
        String text = value == null ? "" : value.strip();
        if (text.isBlank() || text.codePointCount(0, text.length()) > limit)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "名称为空或超出长度限制。");
        return text;
    }
}
