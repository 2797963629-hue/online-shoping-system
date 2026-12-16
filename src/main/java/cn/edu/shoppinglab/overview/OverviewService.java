package cn.edu.shoppinglab.overview;

import cn.edu.shoppinglab.admin.AdminLogMapper;
import cn.edu.shoppinglab.refund.StatisticsMapper;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

@Service
@Transactional(readOnly=true, isolation=Isolation.REPEATABLE_READ)
public class OverviewService {
    private final OverviewMapper overview;
    private final StatisticsMapper statistics;
    private final AdminLogMapper logs;

    public OverviewService(OverviewMapper overview, StatisticsMapper statistics, AdminLogMapper logs) {
        this.overview = overview;
        this.statistics = statistics;
        this.logs = logs;
    }

    public record Merchant(StatisticsMapper.Summary summary, long toShipCount, long pendingRefundCount,
                           long pendingInspectionCount, long soldOutCount, List<ReadyOrder> toShipOrders) {}
    public record ReadyOrder(long orderId, LocalDateTime createdAt, BigDecimal orderAmount, List<Item> items) {}
    public record Item(long productId, String productName, int quantity) {}
    public record Platform(long pendingApplicationCount, long pendingDisputeCount, long enabledShopCount,
                           long onSaleCount, List<TopShop> topShops, List<AdminLogMapper.Entry> recentLogs) {}
    public record TopShop(long shopId, String shopName, BigDecimal netSales) {}

    public Merchant shop(long shop) {
        var summary = statistics.summary(shop).getFirst();
        var counts = overview.shopCounts(shop);
        var orders = overview.toShip(shop).stream().collect(Collectors.groupingBy(
                OverviewMapper.Line::orderId, LinkedHashMap::new, Collectors.toList()));
        return new Merchant(summary, counts.toShipCount(), counts.pendingRefundCount(),
                counts.pendingInspectionCount(), counts.soldOutCount(),
                orders.values().stream().map(OverviewService::order).toList());
    }

    private static ReadyOrder order(List<OverviewMapper.Line> lines) {
        var first = lines.getFirst();
        var amount = lines.stream().map(line -> line.salePrice().multiply(BigDecimal.valueOf(line.quantity())))
                .reduce(BigDecimal.ZERO, BigDecimal::add);
        var items = lines.stream().map(line -> new Item(line.productId(), line.productName(), line.quantity())).toList();
        return new ReadyOrder(first.orderId(), first.createdAt(), amount, items);
    }

    public Platform platform() {
        var counts = overview.platformCounts();
        var top = statistics.ranked(null, 4).stream()
                .map(s -> new TopShop(s.shopId(), s.shopName(), s.netSales())).toList();
        return new Platform(counts.pendingApplicationCount(), counts.pendingDisputeCount(),
                counts.enabledShopCount(), counts.onSaleCount(), top, logs.list(null, 3, 0));
    }
}
