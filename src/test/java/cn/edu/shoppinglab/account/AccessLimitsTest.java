package cn.edu.shoppinglab.account;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.BeansException;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.mock.web.MockServletContext;
import org.springframework.test.context.support.TestPropertySourceUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.hamcrest.Matchers.matchesPattern;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.mock;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class AccessLimitsTest {
    private static final String LOGIN = "/api/session";
    private static final String REGISTER = "/api/accounts";
    private final AnnotationConfigWebApplicationContext context = new AnnotationConfigWebApplicationContext();
    private MockMvc mvc;

    @Configuration
    @EnableWebMvc
    @Import({AccountController.class, AccountService.class, AccessLimits.class})
    static class Config {
        @Bean AccountMapper mapper() { return mock(AccountMapper.class); }
    }

    private void start(String... properties) {
        context.setServletContext(new MockServletContext());
        TestPropertySourceUtils.addInlinedPropertiesToEnvironment(context, properties);
        context.register(Config.class);
        context.refresh();
        mvc = MockMvcBuilders.webAppContextSetup(context).build();
    }

    @AfterEach
    void close() { context.close(); }

    private ResultActions submit(String path, String source, String forwarded) throws Exception {
        return mvc.perform(post(path).contentType("application/json").content("{}")
                .with(r -> { r.setRemoteAddr(source); return r; })
                .header("X-Forwarded-For", forwarded).header("Forwarded", "for=" + forwarded));
    }

    private void limited(ResultActions result) throws Exception {
        result.andExpect(status().isTooManyRequests())
                .andExpect(header().string("Retry-After", matchesPattern("[1-9][0-9]*")))
                .andExpect(header().string("Cache-Control", "no-store"));
    }

    @Test
    void independentBudgetsUseDirectAddressAndOnlyPost() throws Exception {
        start("shop.guard.enabled=true", "shop.guard.login-per-minute=1", "shop.guard.register-per-minute=2");
        submit(LOGIN, "192.0.2.1", "192.0.2.5").andExpect(status().isUnauthorized());
        limited(submit(LOGIN, "192.0.2.1", "192.0.2.6"));
        limited(submit(LOGIN + ";variant=1", "192.0.2.1", "192.0.2.7"));
        submit(LOGIN, "192.0.2.2", "192.0.2.5").andExpect(status().isUnauthorized());
        submit(REGISTER, "192.0.2.1", "192.0.2.6").andExpect(status().isBadRequest());
        submit(REGISTER, "192.0.2.1", "192.0.2.7").andExpect(status().isBadRequest());
        limited(submit(REGISTER, "192.0.2.1", "192.0.2.8"));
        mvc.perform(delete(LOGIN).with(r -> { r.setRemoteAddr("192.0.2.1"); return r; }))
                .andExpect(status().isNoContent());
    }

    @Test
    void disabledUnlessExplicitlyEnabled() throws Exception {
        start("shop.guard.login-per-minute=1", "shop.guard.register-per-minute=1");
        for (int i = 0; i < 3; i++) {
            submit(LOGIN, "127.0.0.1", "192.0.2.1").andExpect(status().isUnauthorized());
            submit(REGISTER, "127.0.0.1", "192.0.2.1").andExpect(status().isBadRequest());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"register-per-minute=0", "login-per-minute=-1", "register-per-minute=0.5",
                            "login-per-minute=", "login-per-minute=1 2"})
    void rejectsInvalidBudget(String property) {
        assertThrows(BeansException.class, () -> start("shop.guard.enabled=true", "shop.guard." + property));
    }

    @Test
    void fullBudgetKeepsLiveSourcesAndReclaimsThemAtExpiry() {
        var clock = new AtomicLong();
        var budget = new AccessLimits.Budget(1, 2, clock::get);
        assertEquals(0, budget.acquire("a"));
        assertEquals(60, budget.acquire("a"));
        clock.set(10_000_000_000L);
        assertEquals(0, budget.acquire("b"));
        assertEquals(50, budget.acquire("c"));
        assertEquals(50, budget.acquire("a"));
        clock.set(59_999_999_999L);
        assertEquals(1, budget.acquire("a"));
        clock.incrementAndGet();
        assertEquals(0, budget.acquire("c"));
        assertEquals(10, budget.acquire("b"));
        clock.set(70_000_000_000L);
        assertEquals(0, budget.acquire("b"));
    }

    @Test
    void simultaneousSubmissionsCannotExceedTheLimit() throws Exception {
        var budget = new AccessLimits.Budget(2, 8, () -> 0L);
        var start = new CountDownLatch(1);
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            var results = IntStream.range(0, 64).mapToObj(i -> pool.submit(() -> {
                start.await();
                return budget.acquire("127.0.0.1");
            })).toList();
            start.countDown();
            int allowed = 0;
            for (var result : results) {
                long retry = result.get();
                if (retry == 0) allowed++;
                else assertEquals(60, retry);
            }
            assertEquals(2, allowed);
        }
    }
}
