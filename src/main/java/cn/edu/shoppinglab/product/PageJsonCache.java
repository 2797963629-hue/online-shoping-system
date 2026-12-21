package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import cn.edu.shoppinglab.product.ProductService.Page;
import java.io.IOException;
import java.io.OutputStream;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.function.Supplier;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

/** 只复用业务缓存刚返回的同一对不可变对象。查询条件或数据相等不能替代对象身份。 */
final class PageJsonCache {
    private record Key(Page page, List<Category> categories) {
        @Override public int hashCode() {
            return System.identityHashCode(page) * 31 + System.identityHashCode(categories);
        }

        @Override public boolean equals(Object other) {
            return other instanceof Key k && k.page == page && k.categories == categories;
        }
    }

    private final LinkedHashMap<Key, byte[]> entries = new LinkedHashMap<>(16, 0.75f, true);
    private final int maxEntries;
    private final int maxBytes;
    private long bytes;

    PageJsonCache(int maxEntries, int maxBytes) {
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
    }

    void write(Page page, List<Category> categories, Supplier<byte[]> encode, OutputStream out) throws IOException {
        var key = new Key(page, categories);
        byte[] data;
        synchronized (entries) { data = entries.get(key); }
        out.write(data == null ? load(key, encode) : data.clone());
    }

    private byte[] load(Key key, Supplier<byte[]> encode) {
        // 原缓存绕过时每次都是新分页对象，不让单次使用的结果挤掉热页。
        String keyword = RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes attrs
                ? attrs.getRequest().getParameter("keyword") : null;
        if (CatalogCache.bypassPage(keyword, key.page.pageSize())) return encode.get();
        // 仅首次编码同一页时互斥，其他页编码、网络写出均不持有全局锁。
        synchronized (key.page) {
            byte[] cached;
            synchronized (entries) { cached = entries.get(key); }
            if (cached != null) return cached.clone();
            byte[] data = encode.get();
            if (data.length <= maxBytes) retain(key, data.clone());
            return data;
        }
    }

    private void retain(Key key, byte[] data) {
        synchronized (entries) {
            entries.put(key, data);
            bytes += data.length;
            while (entries.size() > maxEntries || bytes > maxBytes)
                bytes -= entries.pollFirstEntry().getValue().length;
        }
    }
}
