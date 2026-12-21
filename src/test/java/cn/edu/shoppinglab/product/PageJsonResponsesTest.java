package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.math.BigDecimal;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.boot.http.converter.autoconfigure.HttpMessageConvertersAutoConfiguration;
import org.springframework.boot.jackson.autoconfigure.JacksonAutoConfiguration;
import org.springframework.boot.webmvc.autoconfigure.WebMvcAutoConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.mock.web.MockServletContext;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerAdapter;
import tools.jackson.databind.json.JsonMapper;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class PageJsonResponsesTest {
    @ImportAutoConfiguration({JacksonAutoConfiguration.class, HttpMessageConvertersAutoConfiguration.class,
            WebMvcAutoConfiguration.class})
    @Import({ProductController.class, ProductService.class, PageJsonResponses.class})
    static class Config {
        @Bean ProductMapper mapper() { return mock(ProductMapper.class); }
        @Bean CatalogCache cache() { return new CatalogCache(true); }
        @Bean PlatformTransactionManager transactions() { return mock(PlatformTransactionManager.class); }
    }

    private record OriginalPage(List<Product> items, long total, int page, int pageSize, List<Category> categories) {}

    private static Product item(int stock) {
        return new Product(11, "纸\n笔📒\"&", 1, "文具", new BigDecimal("12.50"), stock, 3, "店", 1, false);
    }

    @Test
    void responseMatchesOriginalAndFollowsInventoryAndCategoryInvalidation() throws Exception {
        try (var context = new AnnotationConfigWebApplicationContext()) {
            context.setServletContext(new MockServletContext());
            context.register(Config.class);
            context.refresh();
            var mvc = MockMvcBuilders.webAppContextSetup(context).build();
            var mapper = context.getBean(ProductMapper.class);
            var cache = context.getBean(CatalogCache.class);
            var filter = new ProductMapper.Filter(null, null, false);
            when(mapper.page(filter, "stock", 24, 0)).thenReturn(List.of(item(5)))
                    .thenReturn(List.of(item(4))).thenReturn(List.of(item(3)));
            var categories = List.of(new Category(1, "文具"));
            when(mapper.categories()).thenReturn(categories).thenReturn(List.of(new Category(2, "书")));
            var converters = context.getBean(RequestMappingHandlerAdapter.class).getMessageConverters();
            assertTrue(converters.stream().filter(c -> c.canWrite(ProductService.Page.class, MediaType.APPLICATION_JSON))
                    .findFirst().orElseThrow() instanceof PageJsonResponses.Writer);
            var json = context.getBean(JsonMapper.class);
            var page = "/products/page";
            var combined = page + "?includeCategories=true";
            for (int i = 0; i < 2; i++) {
                mvc.perform(get(combined)).andExpect(status().isOk())
                        .andExpect(header().string("Cache-Control", "no-store"))
                        .andExpect(content().contentType(MediaType.APPLICATION_JSON))
                        .andExpect(content().bytes(json.writeValueAsBytes(new OriginalPage(List.of(item(5)), 1, 1, 24, categories))));
                mvc.perform(get(page).accept(MediaType.APPLICATION_JSON))
                        .andExpect(content().bytes(json.writeValueAsBytes(new ProductService.Page(List.of(item(5)), 1, 1, 24))));
            }
            assertEquals(4, cache.metrics().l1Hits());
            cache.invalidateStock(Set.of(11L));
            mvc.perform(get(combined)).andExpect(jsonPath("$.items[0].stockQty").value(4));
            cache.invalidate();
            mvc.perform(get(combined)).andExpect(jsonPath("$.items[0].stockQty").value(3))
                    .andExpect(jsonPath("$.categories[0].categoryId").value(2));
            mvc.perform(get(page).accept("application/vnd.shop+json"))
                    .andExpect(content().contentType("application/vnd.shop+json"));
            mvc.perform(get(page).accept("text/plain")).andExpect(status().isNotAcceptable());
            mvc.perform(get("/products/categories")).andExpect(jsonPath("$[0].categoryId").value(2));
        }
    }
}
