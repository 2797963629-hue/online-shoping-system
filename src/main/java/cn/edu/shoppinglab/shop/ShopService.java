package cn.edu.shoppinglab.shop;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.common.exception.BusinessException;
import java.util.UUID;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ShopService {
    public enum Decision { APPROVED, REJECTED }
    public record Form(UUID requestId, String shopName, String introduction) {}
    public record Review(Decision decision, String rejectionReason) {}
    private final ChangeEvents changes;
    private final ShopMapper shops;

    public ShopService(ShopMapper shops, ChangeEvents changes) {
        this.changes = changes;
        this.shops = shops;
    }

    private String required(String value, int limit, String field) {
        String text = value == null ? "" : value.strip();
        if (text.isEmpty() || text.codePointCount(0, text.length()) > limit)
            throw new BusinessException(HttpStatus.BAD_REQUEST, field + "须填写 1 至 " + limit + " 个字符。");
        return text;
    }

    @Transactional
    public void apply(long user, Form form) {
        if (form.requestId() == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "缺少申请编号。");
        String name = required(form.shopName(), 64, "店铺名称");
        String intro = required(form.introduction(), 300, "店铺简介");
        shops.lockApplicant(user);
        if (shops.submitted(user, form.requestId().toString())) return;
        if (shops.owned(user) != null) throw new BusinessException(HttpStatus.CONFLICT, "你已经有一家店铺。");
        var latest = shops.latest(user);
        if (latest != null && latest.status().equals("PENDING"))
            throw new BusinessException(HttpStatus.CONFLICT, "已有待审核申请，请刷新查看进度。");
        if (shops.nameTaken(name)) throw new BusinessException(HttpStatus.CONFLICT, "店铺名称已被使用。");
        shops.apply(user, form.requestId().toString(), name, intro);
        changes.application(user);
    }

    @Transactional
    public ShopMapper.Application review(long admin, long id, Review review) {
        if (review.decision() == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择审核结果。");
        var application = shops.lockApplication(id);
        if (application == null) throw new BusinessException(HttpStatus.NOT_FOUND, "申请不存在。");
        if (application.status().equals(review.decision().name())) return null;
        if (!application.status().equals("PENDING"))
            throw new BusinessException(HttpStatus.CONFLICT, "申请已处理，请刷新。");
        String reason = null;
        if (review.decision() == Decision.APPROVED) {
            try {
                shops.create(application);
                shops.grantMerchant(application.applicantId());
            } catch (DuplicateKeyException conflict) {
                throw new BusinessException(HttpStatus.CONFLICT, "该店名或店主已开店，请核对后拒绝申请并说明原因。");
            }
        } else {
            reason = required(review.rejectionReason(), 200, "拒绝原因");
        }
        shops.review(id, admin, review.decision().name(), reason);
        changes.application(application.applicantId());
        return application;
    }
}
