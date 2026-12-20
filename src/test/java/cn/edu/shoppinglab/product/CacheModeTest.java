package cn.edu.shoppinglab.product;

import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.mock.env.MockEnvironment;
import static org.junit.jupiter.api.Assertions.*;

class CacheModeTest {
    private static int loads(String mode, boolean legacy) {
        var env = new MockEnvironment().withProperty("shop.catalog.cache-enabled", Boolean.toString(legacy))
                .withProperty("shop.catalog.detail-limit", "1");
        if (mode != null) env.setProperty("shop.catalog.cache-mode", mode);
        try (var ctx = new AnnotationConfigApplicationContext()) {
            ctx.setEnvironment(env);
            ctx.register(CatalogCache.class);
            ctx.refresh();
            var cache = ctx.getBean(CatalogCache.class);
            var loads = new AtomicInteger();
            for (long id : new long[]{1, 1, 2, 1}) {
                cache.detail(id, () -> {
                    loads.incrementAndGet();
                    return Optional.empty();
                });
            }
            return loads.get();
        }
    }

    @Test
    void explicitModesOverrideLegacyFlagAndRespectConfiguredCapacity() {
        assertEquals(3, loads("local", false));
        assertEquals(4, loads("off", true));
    }

    @Test
    void missingModePreservesLegacySwitch() {
        assertEquals(4, loads(null, false));
        assertEquals(3, loads(null, true));
    }

    @Test
    void clusterRejectsExplicitAndLegacyCachingEvenWhenAnotherSwitchSaysOff() {
        var env = new MockEnvironment().withProperty("shop.cluster.enabled", "true");
        assertEquals("off", new CatalogCache(env).metrics().mode());
        for (var mode : new String[]{"local", "redis", "tiered"}) {
            env.setProperty("shop.catalog.cache-mode", mode);
            assertThrows(IllegalArgumentException.class, () -> new CatalogCache(env));
        }
        env.setProperty("shop.catalog.cache-mode", "off");
        env.setProperty("shop.catalog.cache-enabled", "true");
        assertThrows(IllegalArgumentException.class, () -> new CatalogCache(env));
    }
}
