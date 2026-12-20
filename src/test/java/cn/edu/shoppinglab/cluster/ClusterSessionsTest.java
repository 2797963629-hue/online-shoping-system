package cn.edu.shoppinglab.cluster;

import cn.edu.shoppinglab.account.AccountController;
import cn.edu.shoppinglab.account.AccountMapper.Profile;
import cn.edu.shoppinglab.account.AccountService;
import cn.edu.shoppinglab.common.security.SessionAccess;
import jakarta.servlet.Filter;
import jakarta.servlet.http.Cookie;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.mock.env.MockEnvironment;
import org.springframework.mock.web.MockServletContext;
import org.springframework.test.context.support.TestPropertySourceUtils;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class ClusterSessionsTest {
    private final ClusterStore store = mock(ClusterStore.class);
    private final AccountService accounts = mock(AccountService.class);
    private final Map<String, Long> sessions = new HashMap<>();
    private final List<AnnotationConfigWebApplicationContext> nodes = new ArrayList<>();

    @Configuration
    @EnableWebMvc
    @Import({AccountController.class, ClusterSessions.class})
    static class Config {}

    private MockMvc node(String... properties) {
        var context = new AnnotationConfigWebApplicationContext();
        nodes.add(context);
        context.setServletContext(new MockServletContext());
        TestPropertySourceUtils.addInlinedPropertiesToEnvironment(context, properties);
        context.addBeanFactoryPostProcessor(factory -> {
            factory.registerSingleton("store", store);
            factory.registerSingleton("accounts", accounts);
        });
        context.register(Config.class);
        context.refresh();
        var filters = context.getBeansOfType(Filter.class).values().toArray(Filter[]::new);
        return MockMvcBuilders.webAppContextSetup(context).addFilters(filters).build();
    }

    @AfterEach
    void close() { nodes.forEach(AnnotationConfigWebApplicationContext::close); }

    private void setupStore(long ttl) {
        doAnswer(call -> {
            sessions.put(call.getArgument(0), call.getArgument(1));
            return null;
        }).when(store).create(anyString(), anyLong(), eq(ttl));
        when(store.find(anyString(), eq(ttl))).thenAnswer(call -> sessions.get(call.getArgument(0)));
        doAnswer(call -> sessions.remove(call.getArgument(0))).when(store).delete(anyString());
        for (long id : List.of(7L, 8L)) {
            var profile = Optional.of(new Profile(id, "customer" + id, "customer"));
            when(accounts.authenticate(eq("customer" + id), isNull())).thenReturn(profile);
            when(accounts.profile(id)).thenReturn(profile);
        }
    }

    private Cookie login(MockMvc node, long id, String name, Cookie... previous) throws Exception {
        var request = post("/api/session").contentType("application/json")
                .content("{\"loginName\":\"customer" + id + "\"}");
        if (previous.length > 0) request.cookie(previous);
        return node.perform(request).andExpect(status().isOk()).andExpect(cookie().httpOnly(name, true))
                .andReturn().getResponse().getCookie(name);
    }

    @Test
    void loginSwitchAndLogoutCrossNodesWithCustomCookieAndTimeout() throws Exception {
        setupStore(120);
        String[] properties = {"shop.cluster.enabled=true", "server.servlet.session.cookie.name=SHOP",
                               "server.servlet.session.timeout=2m"};
        var a = node(properties);
        var b = node(properties);
        Cookie original = login(a, 7, "SHOP");
        b.perform(get("/api/me").cookie(original)).andExpect(status().isOk())
                .andExpect(jsonPath("$.userId").value(7));
        Cookie replacement = login(b, 8, "SHOP", original);
        assertNotEquals(original.getValue(), replacement.getValue());
        a.perform(get("/api/me").cookie(original)).andExpect(status().isUnauthorized());
        a.perform(get("/api/me").cookie(replacement)).andExpect(jsonPath("$.userId").value(8));
        b.perform(delete("/api/session").cookie(replacement)).andExpect(status().isNoContent());
        a.perform(get("/api/me").cookie(replacement)).andExpect(status().isUnauthorized());
    }

    @Test
    void lateResponseCannotRestoreAnExpiredSession() throws Exception {
        setupStore(1800);
        var a = node("shop.cluster.enabled=true");
        Cookie cookie = login(a, 7, "JSESSIONID");
        when(accounts.profile(7L)).thenAnswer(call -> {
            sessions.clear();
            return Optional.of(new Profile(7, "customer7", "customer"));
        });
        a.perform(get("/api/me").cookie(cookie)).andExpect(status().isOk());
        a.perform(get("/api/me").cookie(cookie)).andExpect(status().isUnauthorized());
    }

    @Test
    void outageBlocksPrivateRequestsBeforeBusinessButPublicRoutesStayAvailable() throws Exception {
        var a = node("shop.cluster.enabled=true");
        when(accounts.register(null, null)).thenReturn(new Profile(9, "customer9", "customer"));
        doThrow(new ClusterUnavailableException()).when(store).checkAvailable();
        for (var request : List.of(post("/api/accounts"), post("/api/session"), get("/api/me"),
                                   delete("/api/session"), get("/api/events?scope=storefront"))) {
            a.perform(request.contentType("application/json").content("{}"))
                    .andExpect(status().isServiceUnavailable()).andExpect(header().string("Cache-Control", "no-store"));
        }
        verifyNoInteractions(accounts);
        clearInvocations(store);
        for (String path : List.of("/products/page", "/app.js", "/api/events?scope=catalog")) {
            // 此上下文只注册账户接口。404 表示公开请求已到达 MVC。
            a.perform(get(path).cookie(new Cookie("JSESSIONID", "stale"))).andExpect(status().isNotFound());
        }
        verifyNoInteractions(store);
    }

    @Test
    void disabledByDefault() throws Exception {
        node().perform(get("/api/me")).andExpect(status().isUnauthorized());
        verifyNoInteractions(store);
    }

    @Test
    void lookupFailureAfterPreflightIsNotAnAnonymousSession() throws Exception {
        setupStore(1800);
        var a = node("shop.cluster.enabled=true");
        Cookie cookie = login(a, 7, "JSESSIONID");
        doThrow(new ClusterUnavailableException()).when(store).find(anyString(), anyLong());
        a.perform(get("/api/me").cookie(cookie)).andExpect(status().isServiceUnavailable())
                .andExpect(header().string("Cache-Control", "no-store"));
    }

    @Test
    void duplicateSaveAfterFailedCreationCannotCreateASession() {
        var repository = new ClusterSessions(store, new MockEnvironment());
        var session = repository.createSession();
        session.setAttribute(SessionAccess.USER_ID, 7L);
        doThrow(new ClusterUnavailableException()).doNothing().when(store).create(anyString(), anyLong(), anyLong());
        assertThrows(ClusterUnavailableException.class, () -> repository.save(session));
        repository.save(session);
        verify(store, times(1)).create(session.getId(), 7, 1800);
    }

    @Test
    void failedSessionCreationDoesNotExposeProfileCookieOrRetryAtResponseCommit() throws Exception {
        setupStore(1800);
        var a = node("shop.cluster.enabled=true");
        doThrow(new ClusterUnavailableException()).doAnswer(call -> {
            sessions.put(call.getArgument(0), call.getArgument(1));
            return null;
        }).when(store).create(anyString(), anyLong(), anyLong());
        a.perform(post("/api/session").contentType("application/json").content("{\"loginName\":\"customer7\"}"))
                .andExpect(status().isServiceUnavailable()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(cookie().doesNotExist("JSESSIONID")).andExpect(content().string(""));
        assertTrue(sessions.isEmpty());
    }
}
