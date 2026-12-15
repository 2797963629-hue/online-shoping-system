package cn.edu.shoppinglab.common.exception;

import org.springframework.http.ProblemDetail;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice
class BusinessExceptionHandler {
    @ExceptionHandler(BusinessException.class)
    ProblemDetail invalid(BusinessException error) {
        return ProblemDetail.forStatusAndDetail(error.status(), error.getMessage());
    }
}
