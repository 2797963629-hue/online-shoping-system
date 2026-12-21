package cn.edu.shoppinglab.operations;

import cn.edu.shoppinglab.account.AccountController;
import cn.edu.shoppinglab.account.AccountMapper;
import cn.edu.shoppinglab.account.AccountService;
import cn.edu.shoppinglab.common.security.SessionAccess;
import cn.edu.shoppinglab.events.EventStreams;
import cn.edu.shoppinglab.product.CatalogCache;
import com.zaxxer.hikari.HikariDataSource;
import com.zaxxer.hikari.metrics.MetricsTrackerFactory;
import java.sql.Connection;
import java.sql.SQLTransientConnectionException;
import java.util.Optional;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import static org.hamcrest.Matchers.greaterThan;
import static org.hamcrest.Matchers.nullValue;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class PoolAcquisitionsTest {
    private static final AccountMapper.Profile ADMIN = new AccountMapper.Profile(7, "manager", "admin");

    private AnnotationConfigApplicationContext start(DataSource pool) {
        var context = new AnnotationConfigApplicationContext();
        var accounts = mock(AccountMapper.class);
        when(accounts.profile(7)).thenReturn(Optional.of(ADMIN));
        when(accounts.hasRole(7, "admin")).thenReturn(true);
        var operations = mock(OperationsMapper.class);
        when(operations.backlog()).thenReturn(new OperationsMapper.Backlog(0, 0));
        context.registerBean(DataSource.class, () -> pool);
        context.registerBean(AccountMapper.class, () -> accounts);
        context.registerBean(OperationsMapper.class, () -> operations);
        context.register(SessionAccess.class, EventStreams.class, CatalogCache.class);
        context.scan(OperationsController.class.getPackageName());
        context.refresh();
        return context;
    }

    // 使用真实 Hikari 和控制器，底层 JDBC 连接由测试提供，不依赖数据库。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void loginAndPoolExhaustionAreVisibleToAdminForLazyAndStartedPools(boolean warm) throws Exception {
        var jdbc = mock(DataSource.class);
        var connection = mock(Connection.class);
        when(jdbc.getConnection()).thenReturn(connection);
        when(connection.isValid(anyInt())).thenReturn(true);
        when(connection.getAutoCommit()).thenReturn(true);
        try (var pool = new HikariDataSource()) {
            pool.setDataSource(jdbc);
            pool.setMaximumPoolSize(1);
            pool.setConnectionTimeout(250);
            if (warm) pool.getConnection().close();
            try (var context = start(pool)) {
                var service = mock(AccountService.class);
                when(service.authenticate(anyString(), anyString())).thenAnswer(invocation -> {
                    pool.getConnection().close();
                    return Optional.of(ADMIN);
                });
                var mvc = MockMvcBuilders.standaloneSetup(new AccountController(service),
                        context.getBean(OperationsController.class)).build();
                var session = (MockHttpSession) mvc.perform(post("/api/session").contentType("application/json")
                        .content("""
                                {"loginName":"manager","password":"fixture"}
                                """)).andExpect(status().isOk()).andReturn().getRequest().getSession(false);
                assertNotNull(session);
                mvc.perform(get(OperationsController.PATH).session(session))
                        .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                        .andExpect(jsonPath("$.poolAcquisitions").value(1))
                        .andExpect(jsonPath("$.poolAcquireNanos").value(greaterThan(0L), Long.class))
                        .andExpect(jsonPath("$.poolTimeouts").value(0));
                try (var held = pool.getConnection()) {
                    assertThrows(SQLTransientConnectionException.class, pool::getConnection);
                }
                mvc.perform(get(OperationsController.PATH).session(session))
                        .andExpect(jsonPath("$.poolAcquisitions").value(3))
                        .andExpect(jsonPath("$.poolAcquireMaxNanos").value(greaterThan(100_000_000L), Long.class))
                        .andExpect(jsonPath("$.poolTimeouts").value(1));
            }
        }
    }

    @Test
    void durationSamplesUseNanosecondsAndIgnoreConnectionUsageAndCreation() {
        try (var pool = new HikariDataSource()) {
            var metrics = new PoolAcquisitions(pool);
            metrics.afterSingletonsInstantiated();
            var unavailable = new PoolAcquisitions.Sample(null, null, null, null);
            assertEquals(unavailable, metrics.snapshot());
            var tracker = pool.getMetricsTrackerFactory().create("fixture", null);
            tracker.recordConnectionCreatedMillis(30);
            tracker.recordConnectionAcquiredNanos(700);
            tracker.recordConnectionUsageMillis(90);
            tracker.recordConnectionAcquiredNanos(400);
            tracker.recordConnectionTimeout();
            assertEquals(new PoolAcquisitions.Sample(2L, 1100L, 700L, 1L), metrics.snapshot());
            tracker.close();
            assertEquals(unavailable, metrics.snapshot());
        }
    }

    @Test
    void unsupportedOrUnavailablePoolDoesNotPreventStartup() {
        var failing = mock(HikariDataSource.class);
        doThrow(IllegalStateException.class).when(failing).setMetricsTrackerFactory(any());
        for (var source : new DataSource[]{mock(DataSource.class), failing}) {
            var metrics = new PoolAcquisitions(source);
            metrics.afterSingletonsInstantiated();
            assertEquals(new PoolAcquisitions.Sample(null, null, null, null), metrics.snapshot());
        }
    }

    @Test
    void existingFactoryOrRegistryIsNeverReplacedAndCountersRemainExplicitlyUnavailable() throws Exception {
        var pool = new HikariDataSource();
        var existing = mock(MetricsTrackerFactory.class);
        pool.setMetricsTrackerFactory(existing);
        try (pool; var context = start(pool)) {
            assertSame(existing, pool.getMetricsTrackerFactory());
            var mvc = MockMvcBuilders.standaloneSetup(context.getBean(OperationsController.class)).build();
            mvc.perform(get(OperationsController.PATH).sessionAttr(SessionAccess.USER_ID, 7L))
                    .andExpect(jsonPath("$.poolAcquisitions").value(nullValue()))
                    .andExpect(jsonPath("$.poolAcquireNanos").value(nullValue()))
                    .andExpect(jsonPath("$.poolAcquireMaxNanos").value(nullValue()))
                    .andExpect(jsonPath("$.poolTimeouts").value(nullValue()));
        }
        var managed = mock(HikariDataSource.class);
        when(managed.getMetricRegistry()).thenReturn(new Object());
        try (var context = start(managed)) {
            verify(managed, never()).setMetricsTrackerFactory(any());
        }
    }
}
