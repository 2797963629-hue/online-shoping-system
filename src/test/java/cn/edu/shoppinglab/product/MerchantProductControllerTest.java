package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.common.security.MerchantAccess;
import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.shop.ShopMapper;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.ComponentScan;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.context.annotation.Profile;
import org.springframework.mock.web.MockServletContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class MerchantProductControllerTest {
    private static final String PRODUCTS = "/api/merchant/products";
    private final AnnotationConfigWebApplicationContext context = new AnnotationConfigWebApplicationContext();
    private MockMvc mvc;
    private MerchantProductMapper catalog;

    @Configuration
    @Profile("merchant-product-test")
    @EnableWebMvc
    @ComponentScan(basePackageClasses = BusinessException.class)
    @Import(MerchantProductController.class)
    static class Config {
        @Bean MerchantProductMapper catalog() { return mock(MerchantProductMapper.class); }
        @Bean CategoryMapper categories() { return mock(CategoryMapper.class); }
        @Bean ChangeEvents changes() { return mock(ChangeEvents.class); }
        @Bean MerchantAccess access() {
            var access = mock(MerchantAccess.class);
            when(access.store(any())).thenReturn(new ShopMapper.Store(17, 8, "小店", "", 1, "owner"));
            return access;
        }
    }

    @BeforeEach
    void setup() {
        context.setServletContext(new MockServletContext());
        context.getEnvironment().setActiveProfiles("merchant-product-test");
        context.register(Config.class);
        context.refresh();
        catalog = context.getBean(MerchantProductMapper.class);
        mvc = MockMvcBuilders.webAppContextSetup(context).build();
    }

    @AfterEach
    void close() {
        context.close();
    }

    @Test
    void metadataOnlySkipsTheFullProductQuery() throws Exception {
        mvc.perform(get("/api/merchant/catalog").param("includeProducts", "false"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.shop.shopId").value(17))
                .andExpect(jsonPath("$.products").isArray()).andExpect(jsonPath("$.products").isEmpty());
        verify(catalog, never()).products(anyLong());
    }

    @Test
    void pageDefaultsArePrivateAndNeverLoadTheWholeShop() throws Exception {
        mvc.perform(get(PRODUCTS + "/page"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.items").isArray()).andExpect(jsonPath("$.total").value(0))
                .andExpect(jsonPath("$.page").value(1)).andExpect(jsonPath("$.pageSize").value(20));
        verify(catalog, never()).products(anyLong());
    }

    @Test
    void rejectsInvalidPageAndStateBeforeQuerying() throws Exception {
        for (String query : new String[]{"page=", "page=2147483648", "pageSize=0", "pageSize=101",
                "pageSize=3&pageSize=1", "state=INACTIVE", "state=SHOP_PAUSED"}) {
            mvc.perform(get(PRODUCTS + "/page?" + query)).andExpect(status().isBadRequest());
        }
        verifyNoInteractions(catalog);
    }

    @Test
    void enforcesTextTypeAndCodePointLimitsBeforeWriting() throws Exception {
        String body = """
                {"productName":"商品","unitPrice":2.5,"categoryId":20,"description":"%s","specifications":%s}
                """;
        String description = "📚".repeat(2000);
        String specs = "\"" + "字".repeat(500) + "\"";
        for (String invalid : new String[]{body.formatted(description + "字", specs),
                body.formatted("", "\"" + "字".repeat(501) + "\""), body.formatted("", "123")}) {
            mvc.perform(post(PRODUCTS).contentType("application/json").content(invalid))
                    .andExpect(status().isBadRequest());
        }
        verifyNoInteractions(catalog);
        mvc.perform(post(PRODUCTS).contentType("application/json").content(body.formatted(description, specs)))
                .andExpect(status().isCreated());
    }
}
