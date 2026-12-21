package cn.edu.shoppinglab.operations;

import cn.edu.shoppinglab.account.AccountMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.events.EventStreams;
import cn.edu.shoppinglab.product.CatalogCache;
import com.zaxxer.hikari.HikariDataSource;
import com.zaxxer.hikari.HikariPoolMXBean;
import jakarta.servlet.ServletException;
import java.sql.SQLException;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicLong;
import javax.sql.DataSource;
import org.apache.ibatis.executor.statement.StatementHandler;
import org.apache.ibatis.plugin.InterceptorChain;
import org.apache.ibatis.session.SqlSessionFactory;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mybatis.spring.boot.autoconfigure.MybatisAutoConfiguration;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Primary;
import org.springframework.context.annotation.Profile;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockServletContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;
import org.springframework.web.server.ResponseStatusException;

import static org.hamcrest.Matchers.nullValue;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class OperationsEndpointTest {
    private static final String PATH = "/api/admin/operations";
    private final AnnotationConfigWebApplicationContext context = new AnnotationConfigWebApplicationContext();
    private MockMvc mvc;

    @Configuration
    @Profile("operations-test")
    @EnableWebMvc
    @ComponentScan(basePackageClasses = {OperationsEndpointTest.class, BusinessException.class})
    @Import({SessionAccess.class, EventStreams.class, CatalogCache.class})
    @ImportAutoConfiguration(MybatisAutoConfiguration.class)
    static class Config {
        @Bean DataSource source() { return mock(HikariDataSource.class); }

        @Bean AtomicLong ticker() { return new AtomicLong(); }

        @Bean @Primary OperationsWindow controlledWindow(AtomicLong ticker) {
            return new OperationsWindow(ticker::get);
        }

        @Bean OperationsMapper operations() {
            var mapper = mock(OperationsMapper.class);
            when(mapper.backlog()).thenReturn(new OperationsMapper.Backlog(0, 0));
            return mapper;
        }

        @Bean AccountMapper accounts() {
            var accounts = mock(AccountMapper.class);
            when(accounts.profile(7L)).thenReturn(Optional.of(new AccountMapper.Profile(7L, "manager", "admin")));
            when(accounts.hasRole(7L, "admin")).thenReturn(true);
            when(accounts.profile(8L)).thenReturn(Optional.of(new AccountMapper.Profile(8L, "buyer", "customer")));
            return accounts;
        }
    }

    @RestController
    @Profile("operations-test")
    static class ExampleRoutes {
        @GetMapping({"/products", "/products/{id}", "/api/me/orders/{id}/events", "/api/events", "/admin.html"})
        public void ok() {}

        @GetMapping("/api/conflict")
        public void conflict() { throw new ResponseStatusException(HttpStatus.CONFLICT); }

        @GetMapping("/api/unavailable")
        public void unavailable() { throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE); }

        @GetMapping("/api/broken")
        public void broken() { throw new IllegalStateException("test"); }

        @PostMapping(value = "/api/session", consumes = "application/json")
        public void login() {}

        @GetMapping("/api/query")
        public void query(@RequestAttribute("statement") StatementHandler statement) throws SQLException {
            statement.query(null, null);
        }
    }

    @BeforeEach
    void setup() {
        context.setServletContext(new MockServletContext());
        context.getEnvironment().setActiveProfiles("operations-test");
        context.register(Config.class);
        context.refresh();
        mvc = MockMvcBuilders.webAppContextSetup(context).addFilters(context.getBean(BusinessTiming.class)).build();
    }

    @AfterEach
    void close() {
        // MockMvc 遇到控制器向外抛错时无法走到恢复上下文的步骤。
        RequestContextHolder.resetRequestAttributes();
        context.close();
    }

    @Test
    void cacheCountersAreAdminOnlyAndDoNotExposeKeysOrConnectionSettings() throws Exception {
        String path = "/api/admin/cache-metrics";
        mvc.perform(get(path)).andExpect(status().isUnauthorized());
        mvc.perform(get(path).sessionAttr(SessionAccess.USER_ID, 8L)).andExpect(status().isForbidden());
        mvc.perform(get(path).sessionAttr(SessionAccess.USER_ID, 7L).header("X-Expected-User", "8"))
                .andExpect(status().isForbidden());
        var data = mvc.perform(get(path).sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andReturn().getResponse().getContentAsByteArray();
        var json = new tools.jackson.databind.json.JsonMapper().readTree(data);
        assertEquals("off", json.get("mode").asString());
        assertEquals(13, json.size());
        for (String field : new String[]{"pageLimit", "detailLimit", "l1Hits", "l1Misses", "l1Evictions",
                "l1Coalesced", "l1Entries", "l2Hits", "l2Misses", "l2Errors", "dbLoads", "invalidations"}) {
            assertTrue(json.get(field).isIntegralNumber() && json.get(field).asLong() >= 0, field);
        }
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L)).andExpect(jsonPath("$.requests60s").value(0));
    }

    @Test
    void rejectsAnonymousRequests() throws Exception {
        mvc.perform(get(PATH)).andExpect(status().isUnauthorized());
    }

    @Test
    void rejectsNonAdminsAndOldTabs() throws Exception {
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 8L)).andExpect(status().isForbidden());
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L).header("X-Expected-User", "8"))
                .andExpect(status().isForbidden());
    }

    @Test
    void permitsAdminAndPreventsCaching() throws Exception {
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L).header("X-Expected-User", "7"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"));
    }

    @Test
    void unavailablePoolAndEmptyQueueHaveUnambiguousValues() throws Exception {
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(jsonPath("$.poolActive").value(nullValue()))
                .andExpect(jsonPath("$.poolPending").value(nullValue()))
                .andExpect(jsonPath("$.poolMax").value(nullValue()))
                .andExpect(jsonPath("$.poolAcquisitions").value(nullValue()))
                .andExpect(jsonPath("$.poolAcquireNanos").value(nullValue()))
                .andExpect(jsonPath("$.poolAcquireMaxNanos").value(nullValue()))
                .andExpect(jsonPath("$.poolTimeouts").value(nullValue()))
                .andExpect(jsonPath("$.overdueGroups").value(0))
                .andExpect(jsonPath("$.oldestOverdueSeconds").value(0))
                .andExpect(jsonPath("$.activeStreams").value(0))
                .andExpect(jsonPath("$.heapUsedBytes").isNumber())
                .andExpect(jsonPath("$.heapMaxBytes").isNumber())
                .andExpect(jsonPath("$.uptimeSeconds").isNumber())
                .andExpect(jsonPath("$.sampledAt").isNumber());
    }

    @Test
    void reportsBacklogEvenWhenAnIndividualPoolGaugeIsUnavailable() throws Exception {
        var source = (HikariDataSource) context.getBean(DataSource.class);
        var pool = mock(HikariPoolMXBean.class);
        when(source.getHikariPoolMXBean()).thenReturn(pool);
        when(source.getMaximumPoolSize()).thenReturn(12);
        when(pool.getActiveConnections()).thenReturn(7);
        when(pool.getThreadsAwaitingConnection()).thenReturn(2).thenThrow(new IllegalStateException("unavailable"));
        when(context.getBean(OperationsMapper.class).backlog()).thenReturn(new OperationsMapper.Backlog(130, 17));
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(jsonPath("$.poolActive").value(7))
                .andExpect(jsonPath("$.poolMax").value(12))
                .andExpect(jsonPath("$.poolPending").value(2))
                .andExpect(jsonPath("$.overdueGroups").value(130))
                .andExpect(jsonPath("$.oldestOverdueSeconds").value(17));
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.poolActive").value(nullValue()))
                .andExpect(jsonPath("$.poolMax").value(nullValue()))
                .andExpect(jsonPath("$.poolPending").value(nullValue()))
                .andExpect(jsonPath("$.overdueGroups").value(130));
    }

    @Test
    void countsMethodAndMediaTypeRejectionsBeforeControllerInvocation() throws Exception {
        mvc.perform(post("/products")).andExpect(status().isMethodNotAllowed());
        mvc.perform(post("/api/session").contentType("text/plain").content("invalid"))
                .andExpect(status().isUnsupportedMediaType());
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(jsonPath("$.requests60s").value(2))
                .andExpect(jsonPath("$.errors60s").value(0));
    }

    @Test
    void countsBusinessCompletionsIncludingFailuresButNotStreamsResourcesOrSampling() throws Exception {
        mvc.perform(get(PATH)).andExpect(status().isUnauthorized());
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 8L)).andExpect(status().isForbidden());
        for (String path : new String[]{"/admin.html", "/api/events", "/products", "/products/12",
                "/api/me/orders/1/events"}) mvc.perform(get(path)).andExpect(status().isOk());
        mvc.perform(get("/api/conflict")).andExpect(status().isConflict());
        mvc.perform(get("/api/unavailable")).andExpect(status().isServiceUnavailable());
        assertThrows(ServletException.class, () -> mvc.perform(get("/api/broken")));
        for (int i = 0; i < 2; i++) {
            mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                    .andExpect(jsonPath("$.requests60s").value(6))
                    .andExpect(jsonPath("$.errors60s").value(2));
        }
    }

    @Test
    void timesExecutedStatementsIncludingFailedWritesButSkipsMonitoringAuthentication() throws Exception {
        AtomicLong tick = context.getBean(AtomicLong.class);
        var target = mock(StatementHandler.class);
        when(target.query(null, null)).thenAnswer(call -> {
            tick.addAndGet(200_000_000L);
            return java.util.List.of();
        });
        when(target.update(null)).thenAnswer(call -> {
            tick.addAndGet(199_999_999L);
            return 1;
        }).thenAnswer(call -> {
            tick.addAndGet(201_000_000L);
            throw new SQLException("test");
        });
        var chain = new InterceptorChain();
        // 从实际自动配置的工厂取插件。漏注册时即使拦截器本身可用，这个测试也应失败。
        var factory = context.getBean(SqlSessionFactory.class);
        factory.getConfiguration().getInterceptors().forEach(chain::addInterceptor);
        var statement = (StatementHandler) chain.pluginAll(target);
        var accounts = context.getBean(AccountMapper.class);
        doAnswer(call -> {
            statement.query(null, null);
            return Optional.of(new AccountMapper.Profile(call.getArgument(0), "user", "customer"));
        }).when(accounts).profile(anyLong());

        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 8L)).andExpect(status().isForbidden());
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L)).andExpect(jsonPath("$.slowSql60s").value(0));
        mvc.perform(get("/api/query").requestAttr("statement", statement)).andExpect(status().isOk());
        assertEquals(1, context.getBean(OperationsWindow.class).snapshot().slowSql());
        // 监控请求结束后，同一线程的后台关单等非 HTTP 语句也应继续计数。
        assertNull(RequestContextHolder.getRequestAttributes(), "模拟后台任务时不应携带上一次请求的上下文");
        assertEquals(1, statement.update(null));
        assertThrows(SQLException.class, () -> statement.update(null));
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                .andExpect(jsonPath("$.slowSql60s").value(2))
                .andExpect(jsonPath("$.slowRequests60s").value(0));
        tick.addAndGet(60_000_000_000L);
        mvc.perform(get(PATH).sessionAttr(SessionAccess.USER_ID, 7L)).andExpect(jsonPath("$.slowSql60s").value(0));
    }
}
