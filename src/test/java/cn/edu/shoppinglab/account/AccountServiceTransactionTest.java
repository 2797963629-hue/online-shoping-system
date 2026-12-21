package cn.edu.shoppinglab.account;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.util.Optional;
import java.util.UUID;
import javax.sql.DataSource;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.mybatis.spring.SqlSessionFactoryBean;
import org.mybatis.spring.SqlSessionTemplate;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.UnexpectedRollbackException;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import org.springframework.transaction.support.TransactionTemplate;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.transaction.support.TransactionSynchronizationManager.*;

class AccountServiceTransactionTest {
    @EnableTransactionManagement
    static class Transactions {}

    private final AnnotationConfigApplicationContext context = new AnnotationConfigApplicationContext();
    private final DataSource source = mock(DataSource.class);
    private final Connection jdbc = mock(Connection.class);
    private final DataSourceTransactionManager manager = new DataSourceTransactionManager(source);

    @BeforeEach
    void prepare() throws Exception {
        when(source.getConnection()).thenReturn(jdbc);
        when(jdbc.getAutoCommit()).thenReturn(true);
    }

    private AccountService service(AccountMapper mapper) {
        context.register(Transactions.class, AccountService.class);
        context.registerBean(DataSourceTransactionManager.class, () -> manager);
        context.registerBean(AccountMapper.class, () -> mapper);
        context.refresh();
        return context.getBean(AccountService.class);
    }

    @AfterEach
    void close() { context.close(); }

    @Test
    void standaloneReadsExecuteTheRealMapperEachTimeWithoutStartingJdbcTransactions() throws Exception {
        var factory = new SqlSessionFactoryBean();
        factory.setDataSource(source);
        var sessions = new SqlSessionTemplate(factory.getObject());
        sessions.getConfiguration().addMapper(AccountMapper.class);
        var accounts = service(sessions.getMapper(AccountMapper.class));
        var statement = mock(PreparedStatement.class);
        when(jdbc.prepareStatement(startsWith("SELECT user_id, login_name, role_code FROM user_account WHERE user_id = ?")))
                .thenReturn(statement);
        when(statement.getUpdateCount()).thenReturn(-1);

        assertTrue(accounts.profile(7).isEmpty());
        assertTrue(accounts.profile(7).isEmpty());
        verify(statement, times(2)).setLong(1, 7L);
        verify(statement, times(2)).execute();
        verify(jdbc, times(2)).close();
        verify(jdbc, never()).setAutoCommit(anyBoolean());
        verify(jdbc, never()).setReadOnly(anyBoolean());
        verify(jdbc, never()).commit();
        verify(jdbc, never()).rollback();
    }

    @Test
    void existingTransactionStillParticipatesAndRollsBackEvenIfCallerCatchesFailure() throws Exception {
        var mapper = mock(AccountMapper.class);
        var accounts = service(mapper);
        when(mapper.profile(7)).thenAnswer(call -> {
            assertTrue(isActualTransactionActive());
            assertFalse(isCurrentTransactionReadOnly());
            throw new IllegalStateException("查询失败");
        });
        assertThrows(UnexpectedRollbackException.class, () ->
                new TransactionTemplate(manager).executeWithoutResult(status -> {
                    assertThrows(IllegalStateException.class, () -> accounts.profile(7));
                    assertTrue(status.isRollbackOnly());
                }));
        verify(source).getConnection();
        verify(jdbc).rollback();
        verify(jdbc, never()).commit();
    }

    @Test
    void registrationWritesAndBothAuthenticationReadsKeepTheirOwnTransactions() throws Exception {
        var mapper = mock(AccountMapper.class);
        var accounts = service(mapper);
        var buyer = new AccountMapper.Profile(7, "buyer", "customer");
        var secret = UUID.randomUUID().toString();
        when(mapper.createdProfile()).thenAnswer(call -> {
            assertTrue(isActualTransactionActive());
            assertFalse(isCurrentTransactionReadOnly());
            return buyer;
        });
        assertEquals(buyer, accounts.register("buyer", secret));
        var encoded = ArgumentCaptor.forClass(String.class);
        verify(mapper).createCustomer(eq("buyer"), encoded.capture());
        verify(mapper).grantCustomer(7);
        when(mapper.credentials("buyer")).thenAnswer(call -> {
            assertTrue(isActualTransactionActive());
            assertTrue(isCurrentTransactionReadOnly());
            return Optional.of(new AccountMapper.Credentials(7, encoded.getValue()));
        });
        when(mapper.profile(7)).thenAnswer(call -> {
            assertTrue(isActualTransactionActive());
            assertTrue(isCurrentTransactionReadOnly());
            return Optional.of(buyer);
        });
        assertEquals(Optional.of(buyer), accounts.authenticate("buyer", secret));
        verify(source, times(2)).getConnection();
        verify(jdbc, times(2)).commit();
    }
}
