package cn.edu.shoppinglab.events;

import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.BeanCreationException;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.ScheduledAnnotationBeanPostProcessor;
import org.springframework.scheduling.config.FixedDelayTask;

import static org.junit.jupiter.api.Assertions.*;

class CatalogPacingTest {
    @org.junit.jupiter.api.Test
    void fastFirstSweepThenCoalesceUntilIdle() {
        var env = new MockEnvironment().withProperty("shop.events.catalog-delay-ms", "28");
        env.setActiveProfiles("capacity");
        var fast = new CatalogPacing(env);
        for (int i = 1; i <= 64; i++) {
            assertTrue(fast.allow(i));
            fast.visited(1);
        }
        assertFalse(fast.allow(65));
        assertTrue(fast.allow(66));
        fast.visited(1);
        assertFalse(fast.allow(67));
        for (int i = 0; i < 240; i++) {
            if (fast.allow(67)) fast.visited(1);
        }
        for (int i = 0; i < 8; i++) {
            assertTrue(fast.allow(68));
            fast.visited(8);
        }
        assertFalse(fast.allow(69));
        var normal = new CatalogPacing(new MockEnvironment());
        for (int i = 0; i < 256; i++) {
            assertTrue(normal.allow(i));
            normal.visited(8);
        }
    }

    @EnableScheduling
    static class Scheduling {}

    @ParameterizedTest
    @CsvSource({"normal,28,50", "normal,bad,50", "capacity,,50",
            "capacity,25,25", "capacity,28,28", "capacity,50,50"})
    void onlyCapacityCanAdjustTheCatalogTask(String profile, String value, int expected) {
        assertEquals(Map.of(EventStreams.class.getName() + ".broadcastCatalog", Duration.ofMillis(expected),
                EventStreams.class.getName() + ".heartbeat", Duration.ofSeconds(1)), scheduledDelays(profile, value));
    }

    @ParameterizedTest
    @ValueSource(strings = {"0", "24", "51", "28.5", "bad"})
    void rejectsUnsafeCapacityDelays(String value) {
        var error = assertThrows(BeanCreationException.class, () -> scheduledDelays("capacity", value));
        assertTrue(error.getMostSpecificCause().getMessage().contains("shop.events.catalog-delay-ms"));
    }

    private Map<String, Duration> scheduledDelays(String profile, String value) {
        var environment = new MockEnvironment();
        environment.setActiveProfiles(profile);
        if (value != null) environment.setProperty("shop.events.catalog-delay-ms", value);
        try (var context = new AnnotationConfigApplicationContext()) {
            context.setEnvironment(environment);
            context.register(Scheduling.class, CatalogPacing.class, EventStreams.class);
            context.refresh();
            var processor = context.getBean(ScheduledAnnotationBeanPostProcessor.class);
            var delays = new HashMap<String, Duration>();
            for (var scheduled : processor.getScheduledTasks()) {
                var task = assertInstanceOf(FixedDelayTask.class, scheduled.getTask());
                delays.put(task.toString(), task.getIntervalDuration());
            }
            return delays;
        }
    }
}
