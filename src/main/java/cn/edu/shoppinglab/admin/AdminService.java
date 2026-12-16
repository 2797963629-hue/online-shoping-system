package cn.edu.shoppinglab.admin;

import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.admin.AdminLogMapper.Action;
import cn.edu.shoppinglab.category.CategoryMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.validation.InputValidator;
import cn.edu.shoppinglab.shop.ShopMapper;
import cn.edu.shoppinglab.shop.ShopService;
import java.util.List;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AdminService {
    private final ChangeEvents changes;
    private final AdminMapper admin;
    private final AdminLogMapper logs;
    private final CategoryMapper categories;
    private final ShopService shops;

    public AdminService(AdminMapper admin, AdminLogMapper logs, CategoryMapper categories, ShopService shops, ChangeEvents changes) {
        this.changes = changes;
        this.admin = admin;
        this.logs = logs;
        this.categories = categories;
        this.shops = shops;
    }

    public record Page<T>(List<T> items, long total, int page, int pageSize) {}

    private long offset(int page, int pageSize) {
        if (page < 1 || pageSize < 1 || pageSize > 100)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "页码须为正整数，每页可显示 1 至 100 条记录。");
        return (page - 1L) * pageSize;
    }

    @Transactional(readOnly=true)
    public Page<AdminMapper.Listing> products(AdminMapper.Filter filter, int page, int pageSize) {
        long start = offset(page, pageSize);
        if (filter.keyword().length() > 240 || (filter.shopId() != null && filter.shopId() < 1)
            || (filter.categoryId() != null && filter.categoryId() < 1))
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请核对商品关键词、店铺及分类编号。");
        long total = admin.countProducts(filter);
        return new Page<>(admin.products(filter, pageSize, start), total, page, pageSize);
    }

    @Transactional(readOnly=true)
    public Page<AdminLogMapper.Entry> events(Action action, int page, int pageSize) {
        long start = offset(page, pageSize);
        return new Page<>(logs.list(action, pageSize, start), logs.count(action), page, pageSize);
    }

    @Transactional
    public void review(long actor, long id, ShopService.Review review) {
        ShopMapper.Application applied = shops.review(actor, id, review);
        if (applied == null) return;
        boolean approved = review.decision() == ShopService.Decision.APPROVED;
        logs.recordAction(actor, approved ? Action.APPLICATION_APPROVE : Action.APPLICATION_REJECT,
                null, null, id, null, applied.shopName(), approved ? null : review.rejectionReason().strip());
    }

    @Transactional
    public void createCategory(long actor, String input) {
        String name = InputValidator.name(input, 80);
        try {
            categories.addCategory(name);
        } catch (DuplicateKeyException ex) {
            throw new BusinessException(HttpStatus.CONFLICT, "分类名称已存在。");
        }
        logs.recordAction(actor, Action.CATEGORY_CREATE, null, null, null, admin.createdId(), name, null);
        changes.platform();
    }

    private String reason(String input, boolean required) {
        String value = input == null ? "" : input.strip();
        if (required && value.isBlank())
            throw new BusinessException(HttpStatus.BAD_REQUEST, "请填写处理原因，商家将看到这段说明。");
        if (value.codePointCount(0, value.length()) > 200)
            throw new BusinessException(HttpStatus.BAD_REQUEST, "处理原因不得超过 200 字。");
        return value.isBlank() ? null : value;
    }

    // 锁定目标后核对弹窗打开时的最后一笔操作，防止旧页面覆盖其他管理员的新决定。
    private void checkVersion(Long expected, long current) {
        if (expected != null && expected != current)
            throw new BusinessException(HttpStatus.CONFLICT, "监管状态已更新，请刷新后重新确认。");
    }

    @Transactional
    public void setShop(long actor, long id, Boolean enabled, String input, Long expected) {
        if (enabled == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择营业状态。");
        String note = reason(input, !enabled);
        var shop = admin.lockShop(id);
        if (shop == null) throw new BusinessException(HttpStatus.NOT_FOUND, "店铺不存在。");
        if ((shop.flag() == 1) == enabled) return;
        checkVersion(expected, logs.latestShop(id));
        admin.enable(id, enabled);
        logs.recordAction(actor, enabled ? Action.SHOP_RESUME : Action.SHOP_PAUSE, id, null,
                null, null, shop.name(), note);
        changes.shopState(id);
    }

    @Transactional
    public void setProduct(long actor, long id, Boolean blocked, String input, Long expected) {
        if (blocked == null) throw new BusinessException(HttpStatus.BAD_REQUEST, "请选择监管状态。");
        String note = reason(input, blocked);
        var product = admin.lockProduct(id);
        if (product == null) throw new BusinessException(HttpStatus.NOT_FOUND, "商品不存在。");
        if ((product.flag() == 1) == blocked) return;
        checkVersion(expected, logs.latestProduct(id));
        admin.moderate(id, blocked);
        logs.recordAction(actor, blocked ? Action.PRODUCT_BLOCK : Action.PRODUCT_UNBLOCK,
                product.shopId(), id, null, null, product.name(), note);
        changes.product(product.shopId(), id, ChangeEvents.ProductChange.MODERATION);
    }
}
