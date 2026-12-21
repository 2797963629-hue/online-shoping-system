package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.product.ProductController.CatalogPage;
import cn.edu.shoppinglab.product.ProductService.Page;
import java.io.IOException;
import org.springframework.http.HttpInputMessage;
import org.springframework.http.HttpOutputMessage;
import org.springframework.http.MediaType;
import org.springframework.http.converter.AbstractHttpMessageConverter;
import org.springframework.http.converter.HttpMessageConverters;
import org.springframework.http.converter.json.JacksonJsonHttpMessageConverter;
import org.springframework.stereotype.Component;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;
import tools.jackson.databind.json.JsonMapper;

@Component
final class PageJsonResponses implements WebMvcConfigurer {
    private final CatalogCache catalog;

    PageJsonResponses(CatalogCache catalog) { this.catalog = catalog; }

    @Override
    public void configureMessageConverters(HttpMessageConverters.ServerBuilder builder) {
        if (!catalog.retainsPages()) return;
        builder.configureMessageConvertersList(converters -> {
            for (int i = 0; i < converters.size(); i++) {
                if (converters.get(i) instanceof JacksonJsonHttpMessageConverter json) {
                    converters.add(i, new Writer(json.getMapper()));
                    break;
                }
            }
        });
    }

    static final class Writer extends AbstractHttpMessageConverter<Object> {
        private final JsonMapper mapper;
        private final PageJsonCache cache = new PageJsonCache(128, 1024 * 1024);

        Writer(JsonMapper mapper) {
            super(MediaType.APPLICATION_JSON);
            this.mapper = mapper;
        }

        @Override protected boolean supports(Class<?> type) {
            return type == Page.class || type == CatalogPage.class;
        }

        // 不参与可用媒体类型推断。仅接管 MVC 已协商为普通 JSON 的分页写出。
        @Override protected boolean canWrite(MediaType type) { return MediaType.APPLICATION_JSON.equals(type); }
        @Override public boolean canRead(Class<?> type, MediaType media) { return false; }
        @Override protected Object readInternal(Class<?> type, HttpInputMessage input) {
            throw new UnsupportedOperationException();
        }

        @Override protected void writeInternal(Object body, HttpOutputMessage output) throws IOException {
            CatalogPage combined = body instanceof CatalogPage value ? value : null;
            var page = combined == null ? (Page) body : combined.result();
            cache.write(page, combined == null ? null : combined.categories(),
                    () -> mapper.writeValueAsBytes(body), output.getBody());
        }
    }
}
