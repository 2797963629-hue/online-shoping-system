package cn.edu.shoppinglab.product;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import cn.edu.shoppinglab.product.ProductService.Page;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Supplier;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

class PageJsonCacheTest {
    private final Page page = new Page(List.of(), 0, 1, 24);
    private final PageJsonCache cache = new PageJsonCache(8, 128);

    private static String read(PageJsonCache cache, Page page, List<Category> categories,
                               Supplier<byte[]> encode) throws IOException {
        var out = new ByteArrayOutputStream();
        cache.write(page, categories, encode, out);
        return out.toString(UTF_8);
    }

    @Test
    void onlyIdenticalPageAndCategoryReferencesShareBytes() throws IOException {
        var sameData = new Page(List.of(), 0, 1, 24);
        var categories = List.of(new Category(1, "图书"));
        var refreshed = List.of(new Category(1, "图书"));
        var calls = new AtomicInteger();
        Supplier<byte[]> encode = () -> Integer.toString(calls.incrementAndGet()).getBytes(UTF_8);
        assertEquals("1", read(cache, page, null, encode));
        assertEquals("1", read(cache, page, null, encode));
        assertEquals("2", read(cache, page, categories, encode));
        assertEquals("2", read(cache, page, categories, encode));
        assertEquals("3", read(cache, page, refreshed, encode));
        assertEquals("4", read(cache, sameData, refreshed, encode));
    }

    @Test
    void encodingFailureAllowsRetry() throws IOException {
        assertThrows(IllegalStateException.class, () -> read(cache, page, null, () -> {
            throw new IllegalStateException();
        }));
        assertEquals("{}", read(cache, page, null, () -> "{}".getBytes(UTF_8)));
    }

    @Test
    void neitherFirstNorSubsequentOutputStreamsCanCorruptCachedBytes() throws IOException {
        var sink = new ByteArrayOutputStream() {
            @Override public void write(byte[] data, int offset, int length) {
                super.write(data, offset, length);
                if (length > 0) data[offset] = 0;
            }
        };
        cache.write(page, null, () -> "商品".getBytes(UTF_8), sink);
        cache.write(page, null, () -> fail("expected hit"), sink);
        assertEquals("商品商品", sink.toString(UTF_8));
        assertEquals("商品", read(cache, page, null, () -> fail("expected hit")));
    }

    @Test
    void entryAndByteLimitsEachEvictOlderPages() throws IOException {
        for (var bounded : List.of(new PageJsonCache(1, 128), new PageJsonCache(8, 5))) {
            var second = new Page(List.of(), 0, 2, 24);
            assertEquals("123", read(bounded, page, null, () -> "123".getBytes(UTF_8)));
            assertEquals("456", read(bounded, second, null, () -> "456".getBytes(UTF_8)));
            assertEquals("456", read(bounded, second, null, () -> fail("expected hit")));
            assertEquals("789", read(bounded, page, null, () -> "789".getBytes(UTF_8)));
        }
    }

    @Test
    void bypassedPagesCannotEvictReusableBytes() throws IOException {
        var bounded = new PageJsonCache(1, 64);
        var other = new Page(List.of(), 0, 1, 24);
        Supplier<byte[]> encode = () -> "cold".getBytes(UTF_8);
        read(bounded, page, null, () -> "hot".getBytes(UTF_8));
        read(bounded, new Page(List.of(), 0, 1, 25), null, encode);
        var request = new MockHttpServletRequest();
        request.addParameter("keyword", "长".repeat(121));
        try {
            RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(request));
            read(bounded, other, null, encode);
            RequestContextHolder.resetRequestAttributes();
            TransactionSynchronizationManager.setActualTransactionActive(true);
            read(bounded, new Page(List.of(), 0, 2, 24), null, encode);
        } finally {
            RequestContextHolder.resetRequestAttributes();
            TransactionSynchronizationManager.setActualTransactionActive(false);
        }
        assertEquals("hot", read(bounded, page, null, () -> fail("不可复用的页面挤掉了热页")));
    }

    @Test
    void oversizedResponseIsDeliveredButNeverRetained() throws IOException {
        var bounded = new PageJsonCache(8, 3);
        assertEquals("1234", read(bounded, page, null, () -> "1234".getBytes(UTF_8)));
        assertEquals("123", read(bounded, page, null, () -> "123".getBytes(UTF_8)));
        assertEquals("123", read(bounded, page, null, () -> fail("expected hit at limit")));
    }

    @Test
    void concurrentRequestsEncodeSamePageOnlyOnce() throws Exception {
        var calls = new AtomicInteger();
        var ready = new CountDownLatch(8);
        var responses = new ArrayList<Future<String>>();
        try (var pool = Executors.newFixedThreadPool(8)) {
            for (int i = 0; i < 8; i++) {
                responses.add(pool.submit(() -> {
                    ready.countDown();
                    assertTrue(ready.await(5, TimeUnit.SECONDS));
                    return read(cache, page, null, () -> {
                        calls.incrementAndGet();
                        return "{}".getBytes(UTF_8);
                    });
                }));
            }
            for (var response : responses) assertEquals("{}", response.get(10, TimeUnit.SECONDS));
            assertEquals(1, calls.get());
        }
    }
}
