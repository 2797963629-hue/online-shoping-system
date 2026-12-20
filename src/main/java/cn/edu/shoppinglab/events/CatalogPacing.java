package cn.edu.shoppinglab.events;

import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

@Component
public final class CatalogPacing {
    private static final String PROPERTY = "shop.events.catalog-delay-ms";
    private final int delayMillis;

    public CatalogPacing(Environment environment) {
        String value = environment.matchesProfiles("capacity") ? environment.getProperty(PROPERTY) : null;
        if (value == null) {
            delayMillis = 50;
            return;
        }
        try {
            delayMillis = Integer.parseInt(value);
        } catch (NumberFormatException invalid) {
            throw new IllegalArgumentException(PROPERTY + " 必须是 25 到 50 之间的整数");
        }
        if (delayMillis < 25 || delayMillis > 50) {
            throw new IllegalArgumentException(PROPERTY + " 必须是 25 到 50 之间的整数");
        }
    }

    // 只由单个 fixedDelay 任务访问。空闲后的第一圈加速，不能让连续扣库存
    // 无限续上快速窗口，否则大量回查会抢占下单请求。按实际经过的分组数计圈。
    private long seen;
    private int remaining, quiet;
    private boolean skip;

    boolean allow(long version) {
        if (delayMillis == 50) return true;
        if (version != seen) {
            if (seen == 0 || quiet >= 160) {
                remaining = 64;
                skip = false;
            }
            seen = version;
            quiet = 0;
        } else if (quiet < 160) {
            quiet++;
        }
        if (skip) {
            skip = false;
            return false;
        }
        return true;
    }

    void visited(int groups) {
        if (delayMillis == 50) return;
        remaining = Math.max(0, remaining - groups);
        skip = remaining == 0;
    }

    public int delayMillis() {
        return delayMillis;
    }
}
