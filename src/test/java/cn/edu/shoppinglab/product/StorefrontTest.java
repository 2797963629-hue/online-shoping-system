package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import java.math.BigDecimal;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.PlatformTransactionManager;
import tools.jackson.databind.json.JsonMapper;

import static org.mockito.Mockito.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class StorefrontTest {
    private final ProductMapper mapper = mock(ProductMapper.class);
    private final ProductService products = new ProductService(mapper, new CatalogCache(true),
            mock(PlatformTransactionManager.class));
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new ProductController(products, mapper)).build();

    @Test
    void emptyShopCannotReuseGlobalPageOrCategories() throws Exception {
        var item = new Product(11, "笔", 1, "文具", BigDecimal.ONE, 7, 3, "甲店", 1, false);
        when(mapper.page(new ProductMapper.Filter(null, null, false), "stock", 24, 0))
                .thenReturn(List.of(item));
        when(mapper.categories()).thenReturn(List.of(new Category(1, "文具")));
        mvc.perform(get("/products/page?includeCategories=true"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.items[0].shopId").value(3))
                .andExpect(jsonPath("$.categories[0].categoryId").value(1))
                .andExpect(jsonPath("$.items[0].description").doesNotHaveJsonPath())
                .andExpect(jsonPath("$.items[0].specifications").doesNotHaveJsonPath());
        mvc.perform(get("/products/page?includeCategories=true&shopId=4"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.items").isEmpty())
                .andExpect(jsonPath("$.total").value(0)).andExpect(jsonPath("$.categories").isEmpty());
        mvc.perform(get("/products/categories?shopId=4"))
                .andExpect(status().isOk()).andExpect(jsonPath("$").isEmpty());
    }

    @Test
    void shopFilterAppliesToSecondPageCountAndBothCategoryEndpoints() throws Exception {
        var filter = new ProductMapper.Filter("笔", 1L, true, 3L);
        var item = new Product(12, "笔", 1, "文具", BigDecimal.ONE, 7, 3, "甲店", 1, false);
        when(mapper.count(filter)).thenReturn(2L);
        when(mapper.page(filter, "high", 1, 1)).thenReturn(List.of(item));
        when(mapper.shopCategories(3L)).thenReturn(List.of(new Category(1, "文具"), new Category(2, "数码")));
        mvc.perform(get("/products/page?includeCategories=true&shopId=3&page=2&pageSize=1&sort=high")
                        .param("keyword", " 笔 ").param("categoryId", "1").param("inStock", "1"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.total").value(2))
                .andExpect(jsonPath("$.items[0].productId").value(12))
                .andExpect(jsonPath("$.categories[1].categoryId").value(2));
        mvc.perform(get("/products/categories?shopId=3"))
                .andExpect(status().isOk()).andExpect(jsonPath("$[1].categoryId").value(2));
    }

    @Test
    void hiddenShopCannotBeCachedByBrowser() throws Exception {
        mvc.perform(get("/products/shops/4")).andExpect(status().isNotFound())
                .andExpect(header().string("Cache-Control", "no-store"));
    }

    @Test
    void detailRetainsTextAfterTypedJsonRoundTrip() throws Exception {
        var item = new JsonMapper().readValue("""
                {"productId":11,"productName":"笔","categoryId":1,"categoryName":"文具","unitPrice":1,
                 "stockQty":7,"shopId":3,"shopName":"甲店","editVersion":1,"hasImage":false,
                 "description":"<b>纯文本</b>","specifications":"蓝色 0.5mm"}
                """, Product.class);
        when(mapper.findById(11)).thenReturn(Optional.of(item));
        mvc.perform(get("/products/11")).andExpect(status().isOk())
                .andExpect(jsonPath("$.description").value("<b>纯文本</b>"))
                .andExpect(jsonPath("$.specifications").value("蓝色 0.5mm"));
    }
}
