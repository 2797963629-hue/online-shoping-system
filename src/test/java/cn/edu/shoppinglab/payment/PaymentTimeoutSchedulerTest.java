package cn.edu.shoppinglab.payment;

import java.util.List;
import java.util.stream.LongStream;
import org.junit.jupiter.api.Test;
import static org.mockito.Mockito.*;
import static cn.edu.shoppinglab.payment.PaymentService.Action.EXPIRED;

class PaymentTimeoutSchedulerTest {
    private final PaymentMapper mapper = mock(PaymentMapper.class);
    private final PaymentService service = mock(PaymentService.class);
    private final PaymentTimeoutScheduler scheduler = new PaymentTimeoutScheduler(mapper, service);

    private static List<Long> batch(long first) {
        return LongStream.range(first, first + 100).boxed().toList();
    }

    @Test
    void drainsFullBatchesUntilFirstPartialBatch() {
        when(mapper.overdue()).thenReturn(batch(1)).thenReturn(batch(101)).thenReturn(List.of(201L));
        scheduler.closeExpired();
        verify(service, times(201)).settle(anyLong(), isNull(), eq(EXPIRED));
        verify(service).settle(201L, null, EXPIRED);
        verify(mapper, times(3)).overdue();
    }

    @Test
    void boundsWorkDuringSustainedArrivals() {
        when(mapper.overdue()).thenReturn(batch(1)).thenReturn(batch(101)).thenReturn(batch(201))
                .thenReturn(batch(301)).thenReturn(batch(401)).thenReturn(batch(501));
        scheduler.closeExpired();
        verify(mapper, times(5)).overdue();
        verify(service, times(500)).settle(anyLong(), isNull(), eq(EXPIRED));
        verify(service, never()).settle(501L, null, EXPIRED);
    }

    @Test
    void retriesFailedGroupNextTickAndFinishesOtherGroupsInCurrentBatch() {
        when(mapper.overdue()).thenReturn(batch(1)).thenReturn(List.of(1L));
        when(service.settle(1L, null, EXPIRED)).thenThrow(new IllegalStateException("test")).thenReturn("EXPIRED");
        scheduler.closeExpired();
        verify(mapper).overdue();
        verify(service).settle(100L, null, EXPIRED);
        verify(service).settle(1L, null, EXPIRED);
        scheduler.closeExpired();
        verify(service, times(2)).settle(1L, null, EXPIRED);
        verify(service, times(1)).settle(100L, null, EXPIRED);
    }
}
