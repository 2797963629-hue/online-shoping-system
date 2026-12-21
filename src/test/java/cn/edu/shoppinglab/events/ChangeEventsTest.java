package cn.edu.shoppinglab.events;

import cn.edu.shoppinglab.category.CategoryMapper.Category;
import cn.edu.shoppinglab.inventory.InventoryMapper;
import cn.edu.shoppinglab.inventory.InventoryService;
import cn.edu.shoppinglab.order.dto.CheckoutLine;
import cn.edu.shoppinglab.product.CatalogCache;
import cn.edu.shoppinglab.product.Product;
import cn.edu.shoppinglab.product.ProductMapper;
import cn.edu.shoppinglab.product.ProductService;
import java.math.BigDecimal;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.transaction.support.TransactionSynchronizationUtils;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class ChangeEventsTest {
    private final CatalogCache cache = new CatalogCache(true);
    private final ProductMapper products = mock(ProductMapper.class);
    private final InventoryMapper ledger = mock(InventoryMapper.class);
    private final ProductService service = new ProductService(products, cache, mock(PlatformTransactionManager.class));
    private final ChangeMapper mapper = mock(ChangeMapper.class);
    private final EventStreams streams = mock(EventStreams.class);
    private final ChangeEvents changes = new ChangeEvents(mapper, streams, cache);
    private final InventoryService inventory = new InventoryService(ledger, changes);

    private static Product product(long id, int qty) {
        return new Product(id, id == 11 ? "笔" : "书", 1, "文具", BigDecimal.ONE, qty, 3, "店", 1, false);
    }

    private ProductService.Page page(String name) {
        return service.page(name, null, null, null, null, null);
    }

    @BeforeEach
    void prepare() {
        when(products.page(new ProductMapper.Filter("笔", null, false), "stock", 24, 0))
                .thenReturn(List.of(product(11, 3))).thenReturn(List.of(product(11, 2)));
        when(products.page(new ProductMapper.Filter("书", null, false), "stock", 24, 0))
                .thenReturn(List.of(product(12, 8))).thenReturn(List.of(product(12, 7)));
        when(products.findById(11)).thenReturn(Optional.of(product(11, 3))).thenReturn(Optional.of(product(11, 2)));
        when(products.findById(12)).thenReturn(Optional.of(product(12, 8))).thenReturn(Optional.of(product(12, 7)));
        when(products.categories()).thenReturn(List.of(new Category(1, "文具"))).thenReturn(List.of());
        when(ledger.reserve(any())).thenReturn(1);
        when(ledger.appendReservations(eq(7L), anyList())).thenAnswer(call -> ((List<?>) call.getArgument(1)).size());
        TransactionSynchronizationManager.initSynchronization();
    }

    @Test
    void allReservationLinesAreEvictedTogether() {
        assertEquals(3, page("笔").items().getFirst().stockQty());
        assertEquals(8, page("书").items().getFirst().stockQty());
        var empty = page("空");
        inventory.reserve(7, List.of(
                new CheckoutLine(80, 3, 11, "笔", BigDecimal.ONE, 1, 3),
                new CheckoutLine(80, 3, 12, "书", BigDecimal.ONE, 1, 8)));
        TransactionSynchronizationUtils.triggerAfterCommit();
        assertEquals(2, page("笔").items().getFirst().stockQty());
        assertEquals(7, page("书").items().getFirst().stockQty());
        assertSame(empty, page("空"));
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 1, 2})
    void oneVisibilityCheckPerTransactionAndOnlyEntirelyPublicBatchesCarryIds(int visibleCount) {
        var ids = Set.of(11L, 12L);
        when(streams.catalogVersion()).thenReturn(8L);
        when(mapper.visibleStock(ids)).thenReturn(switch (visibleCount) {
            case 0 -> Set.of();
            case 1 -> Set.of(12L);
            default -> ids;
        });
        changes.stock(3, 11, 4, 3);
        changes.stock(3, 11, 3, 2);
        changes.stock(4, 12, 1, 2);
        verifyNoInteractions(mapper);
        TransactionSynchronizationUtils.triggerBeforeCommit(false);
        verify(mapper).visibleStock(ids);
        verifyNoMoreInteractions(mapper);
        verify(streams, never()).publish(anyMap(), anySet(), anyLong());
        TransactionSynchronizationUtils.triggerAfterCommit();
        verify(streams).publish(argThat(batch -> batch.containsKey(Audience.CATALOG) == (visibleCount > 0)
                && batch.containsKey(Audience.merchant(3)) && batch.containsKey(Audience.merchant(4))),
                eq(visibleCount == 2 ? ids : Set.<Long>of()), eq(8L));
    }

    @Test
    void sellingOutTakesPrecedenceOverOtherQuantityChanges() {
        when(mapper.publicProduct(12, false, false)).thenReturn(true);
        changes.stock(3, 11, 2, 1);
        changes.stock(3, 12, 1, 0);
        TransactionSynchronizationUtils.triggerBeforeCommit(false);
        TransactionSynchronizationUtils.triggerAfterCommit();
        verify(mapper, never()).visibleStock(anySet());
        verify(streams).publish(argThat(batch -> batch.containsKey(Audience.CATALOG)), eq(Set.of()), anyLong());
    }

    @AfterEach
    void clear() {
        TransactionSynchronizationManager.clearSynchronization();
    }

    private void reserve(int quantity) {
        inventory.reserve(7, List.of(new CheckoutLine(80, 3, 11, "笔", BigDecimal.ONE, quantity, 3)));
    }

    @Test
    void reservationOnlyExpiresAffectedPagesAndDetailsAfterCommit() {
        var before = page("笔");
        var other = page("书");
        var categories = service.categories();
        assertEquals(3, service.findById(11).orElseThrow().stockQty());
        assertEquals(8, service.findById(12).orElseThrow().stockQty());
        reserve(1);
        assertSame(before, page("笔"));
        TransactionSynchronizationUtils.triggerAfterCommit();
        assertEquals(2, page("笔").items().getFirst().stockQty());
        assertEquals(2, service.findById(11).orElseThrow().stockQty());
        assertSame(other, page("书"));
        assertEquals(8, service.findById(12).orElseThrow().stockQty());
        assertEquals(categories, service.categories());
    }

    @Test
    void releaseWhileStillInStockPreservesOtherPages() {
        var other = page("书");
        when(ledger.lock(3, 11)).thenReturn(1);
        when(ledger.update(3, 11, 2)).thenReturn(1);
        inventory.release(3, 11, null, 80, 1);
        TransactionSynchronizationUtils.triggerAfterCommit();
        assertSame(other, page("书"));
    }

    @Test
    void sellingOutInvalidatesEvenPagesThatDidNotContainTheProduct() {
        var other = page("书");
        reserve(3);
        TransactionSynchronizationUtils.triggerAfterCommit();
        assertNotSame(other, page("书"));
    }

    @Test
    void restockingFromZeroInvalidatesTheWholeCatalog() {
        var other = page("书");
        when(ledger.lock(3, 11)).thenReturn(0);
        when(ledger.update(3, 11, 1)).thenReturn(1);
        inventory.release(3, 11, null, 80, 1);
        TransactionSynchronizationUtils.triggerAfterCommit();
        assertNotSame(other, page("书"));
    }

    @Test
    void stockUpdatesCannotNarrowAnEditInTheSameTransaction() {
        var other = page("书");
        changes.product(3, 13, ChangeEvents.ProductChange.EDITED);
        reserve(1);
        TransactionSynchronizationUtils.triggerAfterCommit();
        assertNotSame(other, page("书"));
    }

    @Test
    void rollbackKeepsAffectedPages() {
        var before = page("笔");
        reserve(1);
        TransactionSynchronizationUtils.triggerBeforeCommit(false);
        TransactionSynchronizationUtils.triggerAfterCompletion(TransactionSynchronization.STATUS_ROLLED_BACK);
        verify(streams, never()).publish(anyMap(), anySet(), anyLong());
        assertSame(before, page("笔"));
    }
}
