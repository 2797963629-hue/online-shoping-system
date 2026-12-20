package cn.edu.shoppinglab.account;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.SessionAccess;
import java.util.Optional;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpStatus;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpSession;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.junit.jupiter.web.SpringJUnitWebConfig;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.WebApplicationContext;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringJUnitWebConfig(SessionGuardTest.Config.class)
class SessionGuardTest {
    @Configuration
    @EnableWebMvc
    @Import(AccountController.class)
    @ComponentScan(basePackageClasses = BusinessException.class)
    static class Config {}

    @MockitoBean AccountService accounts;
    private MockMvc mvc;
    private final MockHttpSession old = new MockHttpSession();
    private final AccountMapper.Profile buyer = new AccountMapper.Profile(9L, "buyer", "customer");

    @BeforeEach
    void setup(@Autowired WebApplicationContext context) {
        mvc = MockMvcBuilders.webAppContextSetup(context).build();
        old.setAttribute(SessionAccess.USER_ID, 7L);
    }

    @Test
    void successfulLoginAndRegistrationReplaceTheSessionAndDiscardPriorState() throws Exception {
        when(accounts.authenticate(any(), any())).thenReturn(Optional.of(buyer));
        when(accounts.register(any(), any())).thenReturn(buyer);
        for (String path : new String[]{"/api/session", "/api/accounts"}) {
            var previous = new MockHttpSession();
            previous.setAttribute(SessionAccess.USER_ID, 7L);
            previous.setAttribute("oldState", true);
            var fresh = mvc.perform(post(path).session(previous).contentType("application/json").content("{}"))
                    .andExpect(status().is(path.endsWith("accounts") ? 201 : 200))
                    .andExpect(header().string("Cache-Control", "no-store"))
                    .andExpect(jsonPath("$.userId").value(9))
                    .andReturn().getRequest().getSession(false);
            assertTrue(previous.isInvalid());
            assertNotNull(fresh);
            assertNotEquals(previous.getId(), fresh.getId());
            assertEquals(9L, fresh.getAttribute(SessionAccess.USER_ID));
            assertNull(fresh.getAttribute("oldState"));
        }
    }

    @Test
    void rejectedLoginLeavesExistingIdentityIntactAndDoesNotCreateAnotherSession() throws Exception {
        mvc.perform(post("/api/session").session(old).contentType("application/json").content("{}"))
                .andExpect(status().isUnauthorized()).andExpect(header().string("Cache-Control", "no-store"));
        assertEquals(7L, old.getAttribute(SessionAccess.USER_ID));
        var anonymous = mvc.perform(post("/api/session").contentType("application/json").content("{}"))
                .andExpect(status().isUnauthorized()).andReturn().getRequest();
        assertNull(anonymous.getSession(false));
    }

    @Test
    void staleTabCannotReadOrLogOutTheNewIdentity() throws Exception {
        mvc.perform(get("/api/me").session(old).header("X-Expected-User", "9"))
                .andExpect(status().isForbidden());
        mvc.perform(delete("/api/session").session(old).header("X-Expected-User", "9"))
                .andExpect(status().isForbidden()).andExpect(header().string("Cache-Control", "no-store"));
        assertEquals(7L, old.getAttribute(SessionAccess.USER_ID));
        mvc.perform(delete("/api/session").session(old).header("X-Expected-User", "7"))
                .andExpect(status().isNoContent());
        assertTrue(old.isInvalid());
    }

    @Test
    void logoutWithoutHeaderIsIdempotentAndNeverCreatesASession() throws Exception {
        mvc.perform(delete("/api/session").session(old)).andExpect(status().isNoContent());
        assertTrue(old.isInvalid());
        var request = mvc.perform(delete("/api/session")).andExpect(status().isNoContent())
                .andReturn().getRequest();
        assertNull(request.getSession(false));
        mvc.perform(delete("/api/session").session(new MockHttpSession()).header("X-Expected-User", "7"))
                .andExpect(status().isNoContent());
    }

    @Test
    void privilegesDependOnCurrentRolesNotSessionAttributesOrPrimaryRole() {
        var mapper = mock(AccountMapper.class);
        var access = new SessionAccess(mapper);
        var request = new MockHttpServletRequest();
        request.setSession(old);
        old.setAttribute("role", "admin");
        when(mapper.profile(7L)).thenReturn(Optional.of(new AccountMapper.Profile(7L, "user", "admin")));
        when(mapper.hasRole(7L, "admin")).thenReturn(true, false);
        assertEquals(7L, access.requireRole(request, "admin"));
        assertEquals(HttpStatus.FORBIDDEN, assertThrows(ResponseStatusException.class,
                () -> access.requireRole(request, "admin")).getStatusCode());
        old.invalidate();
        assertEquals(HttpStatus.UNAUTHORIZED, assertThrows(ResponseStatusException.class,
                () -> access.requireRole(request, "admin")).getStatusCode());
    }
}
