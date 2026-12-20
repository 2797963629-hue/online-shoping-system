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

    public int delayMillis() {
        return delayMillis;
    }
}
