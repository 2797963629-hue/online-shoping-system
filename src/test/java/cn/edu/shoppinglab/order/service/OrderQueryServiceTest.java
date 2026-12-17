package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.order.mapper.OrderQueryMapper;
import cn.edu.shoppinglab.order.mapper.OrderQueryMapper.Header;
import cn.edu.shoppinglab.order.mapper.OrderQueryMapper.Row;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class OrderQueryServiceTest {
    private final OrderQueryMapper mapper = mock(OrderQueryMapper.class);
    private final OrderQueryService service = new OrderQueryService(mapper);
    private static final LocalDateTime TIME = LocalDateTime.of(2026, 12, 17, 15, 30, 7, 123456000);

    @Test
    void cursorKeepsMicrosecondsAndBindsShopAndFilter() {
        var last = new Header(Long.MAX_VALUE, TIME);
        String cursor = OrderPageCursor.encode(last, 42, true);
        assertEquals(last, OrderPageCursor.decode(cursor, 42, true));
        assertNull(OrderPageCursor.decode(null, 42, true));
        assertThrows(BusinessException.class, () -> OrderPageCursor.decode(cursor, 43, true));
        assertThrows(BusinessException.class, () -> OrderPageCursor.decode(cursor, 42, false));
        assertThrows(BusinessException.class, () -> OrderPageCursor.decode(cursor + "=", 42, true));
        assertThrows(BusinessException.class, () -> OrderPageCursor.decode("x".repeat(81), 42, true));
        String zero = OrderPageCursor.encode(new Header(0, TIME), 42, true);
        assertThrows(BusinessException.class, () -> OrderPageCursor.decode(zero, 42, true));
    }

    @ParameterizedTest
    @ValueSource(strings={"", "0", "-1", "51", "1.5", "abc", "999999999999999999"})
    void invalidPageSizeDoesNotRunSql(String limit) {
        assertThrows(BusinessException.class, () -> service.page(42, limit, null, null));
        verifyNoInteractions(mapper);
    }

    @Test
    void emptyShopDoesNotExpandDetails() {
        var page = service.page(42, null, null, null);
        assertTrue(page.items().isEmpty());
        assertFalse(page.hasMore());
        assertNull(page.nextCursor());
        verify(mapper).headers(42, false, null, 21);
        verifyNoMoreInteractions(mapper);
    }

    @Test
    void sameTimestampUsesLastIncludedHeaderAndExpandsOnlyRequestedOrders() {
        var first = new Header(102, TIME);
        var second = new Header(101, TIME);
        var a = row(102, 5, 3, "0.10");
        var b = row(102, 6, 2, "12.34");
        var c = row(101, 7, 1, "1.20");
        when(mapper.headers(42, true, null, 2)).thenReturn(List.of(first, second));
        when(mapper.pageRows(42, List.of(102L))).thenReturn(List.of(a, b));
        when(mapper.headers(42, true, first, 2)).thenReturn(List.of(second));
        when(mapper.pageRows(42, List.of(101L))).thenReturn(List.of(c));

        var page = service.page(42, "1", "TO_SHIP", null);
        assertTrue(page.hasMore());
        assertEquals(first, OrderPageCursor.decode(page.nextCursor(), 42, true));
        assertEquals(1, page.items().size());
        var order = page.items().getFirst();
        assertEquals(2, order.items().size());
        assertEquals(5, order.quantity());
        assertEquals(new BigDecimal("24.98"), order.orderAmount());
        assertNull(order.salePrice());

        var end = service.page(42, "1", "TO_SHIP", page.nextCursor());
        assertFalse(end.hasMore());
        assertNull(end.nextCursor());
        assertEquals(101, end.items().getFirst().orderId());
        verify(mapper, times(2)).pageRows(eq(42L), anyList());
        verify(mapper, never()).rows(any(), any(), any(), any(), anyBoolean());
    }

    private Row row(long order, long product, int quantity, String price) {
        var line = mock(Row.class);
        when(line.orderId()).thenReturn(order);
        when(line.createdAt()).thenReturn(TIME);
        when(line.orderStatus()).thenReturn("TO_SHIP");
        when(line.productId()).thenReturn(product);
        when(line.quantity()).thenReturn(quantity);
        when(line.salePrice()).thenReturn(new BigDecimal(price));
        return line;
    }
}
