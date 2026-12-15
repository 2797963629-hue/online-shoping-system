package cn.edu.shoppinglab.trade;

import java.math.BigDecimal;
import org.springframework.http.HttpStatus;
import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

class ShopInput extends RuntimeException {
    private final HttpStatus status;

    ShopInput(HttpStatus status, String message) {
        super(message);
        this.status = status;
    }

    HttpStatus status() { return status; }

    static BigDecimal price(BigDecimal value) {
        if (value == null || value.signum() < 0 || value.compareTo(new BigDecimal("9999999999.99")) > 0
                || value.stripTrailingZeros().scale() > 2)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "请输入有效单价，最多保留两位小数。");
        return value;
    }

    static int integer(BigDecimal value, String message) {
        if (value != null) {
            try { return value.intValueExact(); }
            catch (ArithmeticException ignored) { }
        }
        throw new ShopInput(HttpStatus.BAD_REQUEST, message);
    }

    static String name(String value, int limit) {
        String text = value == null ? "" : value.strip();
        if (text.isBlank() || text.codePointCount(0, text.length()) > limit)
            throw new ShopInput(HttpStatus.BAD_REQUEST, "名称为空或超出长度限制。");
        return text;
    }
}

@RestControllerAdvice
class ShopErrors {
    @ExceptionHandler(ShopInput.class)
    ProblemDetail invalid(ShopInput error) {
        return ProblemDetail.forStatusAndDetail(error.status(), error.getMessage());
    }
}
