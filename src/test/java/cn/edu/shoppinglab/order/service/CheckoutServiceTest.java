package cn.edu.shoppinglab.order.service;

import cn.edu.shoppinglab.address.AddressMapper;
import cn.edu.shoppinglab.cart.CartMapper;
import cn.edu.shoppinglab.common.exception.BusinessException;
import cn.edu.shoppinglab.events.ChangeEvents;
import cn.edu.shoppinglab.inventory.InventoryMapper;
import cn.edu.shoppinglab.inventory.InventoryService;
import cn.edu.shoppinglab.order.dto.*;
import cn.edu.shoppinglab.order.mapper.CheckoutMapper;
import cn.edu.shoppinglab.order.mapper.OrderStatusMapper;
import java.math.BigDecimal;
import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataIntegrityViolationException;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class CheckoutServiceTest {
    private final CheckoutMapper checkout = mock(CheckoutMapper.class);
    private final CartMapper cart = mock(CartMapper.class);
    private final AddressMapper addresses = mock(AddressMapper.class);
    private final OrderQueryService query = mock(OrderQueryService.class);
    private final InventoryMapper ledger = mock(InventoryMapper.class);
    private final ChangeEvents changes = mock(ChangeEvents.class);
    private final CheckoutService service = new CheckoutService(checkout, cart, addresses, query,
            new InventoryService(ledger, changes), mock(OrderStatusMapper.class), changes);
    private final UUID token = UUID.randomUUID();
    private final CheckoutSelection a = line(11, 2, "1.20");
    private final CheckoutSelection b = line(12, 3, "0.15");

    private CheckoutSelection line(long id, int qty, String price) {
        return new CheckoutSelection(id, BigDecimal.valueOf(qty), new BigDecimal(price));
    }

    private CheckoutRequest request(CheckoutSelection... items) {
        return new CheckoutRequest(token, 7L, 9L, 1L, List.of(items));
    }

    private OrderDetail snapshot() {
        var order = mock(OrderDetail.class);
        when(order.orderAmount()).thenReturn(new BigDecimal("2.85"));
        when(order.items()).thenReturn(List.of(
                new OrderLine(11,"甲","PURCHASE",2,new BigDecimal("1.20"),false,0),
                new OrderLine(12,"乙","PURCHASE",3,new BigDecimal("0.15"),false,0)));
        when(checkout.find(7, token.toString())).thenReturn(new CheckoutMapper.Group(8, "CART", 9L, 1L));
        return order;
    }

    @Test
    void retryComparesTheWholeSnapshotWithoutUsingLiveCartOrPrices() {
        var order = snapshot();
        when(query.orders(7L, null, null, 8L)).thenReturn(List.of(order));
        var retry = service.purchase(7, request(b, line(11, 2, "1.2")), true);
        assertEquals(new BigDecimal("2.85"), retry.totalAmount());
        assertThrows(BusinessException.class, () -> service.purchase(7, request(a), true));
        assertThrows(BusinessException.class, () -> service.purchase(7, request(a, line(12, 2, "0.15")), true));
        assertThrows(BusinessException.class, () -> service.purchase(7, request(a, line(12, 3, "0.16")), true));
        assertThrows(BusinessException.class, () -> service.purchase(7, request(a, b, line(13, 1, "1")), true));
        assertThrows(BusinessException.class, () -> service.purchase(7,
                new CheckoutRequest(token, 7L, 9L, 2L, List.of(a,b)), true));
        verify(checkout, never()).lockProduct(anyLong());
        verifyNoInteractions(ledger, addresses, cart, changes);
    }

    private List<CheckoutLine> prepare() {
        var order = snapshot();
        when(query.orders(7L, null, null, 8L)).thenReturn(List.of()).thenReturn(List.of(order));
        when(addresses.lockAddress(7, 9)).thenReturn(new AddressMapper.Address(9,"顾客","电话","地址",1));
        when(cart.lockItem(7, 11)).thenReturn(2);
        when(cart.lockItem(7, 12)).thenReturn(3);
        when(checkout.lockProduct(11)).thenReturn(new CheckoutMapper.Offer(11,"甲",a.confirmedPrice(),2,1,0,1,6,3,"店"));
        when(checkout.lockProduct(12)).thenReturn(new CheckoutMapper.Offer(12,"乙",b.confirmedPrice(),9,1,0,1,6,3,"店"));
        when(checkout.orderId()).thenReturn(80L);
        var lines = List.of(new CheckoutLine(80,3,11,"甲",a.confirmedPrice(),2,2),
                            new CheckoutLine(80,3,12,"乙",b.confirmedPrice(),3,9));
        when(checkout.addItems(lines)).thenReturn(2);
        when(ledger.reserve(any())).thenReturn(1);
        when(ledger.appendReservations(7, lines)).thenReturn(2);
        when(cart.removeSelected(7, lines)).thenReturn(2);
        return lines;
    }

    @Test
    void locksInOrderThenUsesTheSameStockSnapshotForTheWholeBatch() {
        var lines = prepare();
        service.purchase(7, request(b, a), true);
        var sequence = inOrder(cart, checkout, ledger);
        sequence.verify(cart).lockItem(7, 11);
        sequence.verify(cart).lockItem(7, 12);
        sequence.verify(checkout).lockProduct(11);
        sequence.verify(checkout).lockProduct(12);
        sequence.verify(checkout).addItems(lines);
        sequence.verify(ledger).reserve(lines.getFirst());
        sequence.verify(ledger).reserve(lines.getLast());
        sequence.verify(ledger).appendReservations(7, lines);
        sequence.verify(cart).removeSelected(7, lines);
        verify(ledger, never()).lock(anyLong(), anyLong());
        verify(changes).cart(7);
    }

    @Test
    void incompleteDetailsStopBeforeReserving() {
        var lines = prepare();
        when(checkout.addItems(lines)).thenReturn(1);
        assertThrows(IllegalStateException.class, () -> service.purchase(7, request(a,b), true));
        verify(ledger, never()).reserve(any());
        verify(cart, never()).removeSelected(anyLong(), anyList());
    }

    @Test
    void changedStockStopsBeforeWritingLogs() {
        var lines = prepare();
        when(ledger.reserve(lines.getLast())).thenReturn(0);
        assertThrows(BusinessException.class, () -> service.purchase(7, request(a,b), true));
        verify(ledger, never()).appendReservations(anyLong(), anyList());
        verify(cart, never()).removeSelected(anyLong(), anyList());
    }

    @Test
    void ledgerFailurePropagatesToTransactionAndPreventsCartDeletion() {
        var lines = prepare();
        when(ledger.appendReservations(7, lines)).thenReturn(1).thenThrow(new DataIntegrityViolationException("模拟流水故障"));
        assertThrows(IllegalStateException.class, () -> service.purchase(7, request(a,b), true));
        when(query.orders(7L, null, null, 8L)).thenReturn(List.of());
        assertThrows(DataIntegrityViolationException.class, () -> service.purchase(7, request(a,b), true));
        verify(cart, never()).removeSelected(anyLong(), anyList());
    }

    @Test
    void partialCartDeletionFailsTheCheckout() {
        var lines = prepare();
        when(cart.removeSelected(7, lines)).thenReturn(1);
        assertThrows(BusinessException.class, () -> service.purchase(7, request(a,b), true));
        verify(changes, never()).cart(anyLong());
    }
}
