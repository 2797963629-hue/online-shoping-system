"""GG-029 离线验证。外部数据库、HTTP 和等待均由固定输入代替。"""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
import unittest
from unittest.mock import Mock, patch

import cache_fault as fault


METRICS = dict(mode='tiered', pageLimit=256, detailLimit=1024, l1Hits=11, l1Misses=9,
               l1Evictions=0, l1Coalesced=2, l1Entries=4, l2Hits=4, l2Misses=5,
               l2Errors=1, dbLoads=5, invalidations=2)


class FaultTest(unittest.TestCase):
    def test_denied_roles_and_mismatched_admin_cannot_receive_metrics_even_in_error_bodies(self):
        def verify(guest=(401, {}), customer=(403, {}), merchant=(403, {}), mismatch=(403, {})):
            buyer, seller, admin = Mock(), Mock(), Mock()
            buyer.check.return_value = dict(userId=7)
            buyer.send.return_value = customer
            seller.send.return_value = merchant
            admin.check.side_effect = [dict(userId=8), METRICS]
            admin.send.return_value = mismatch
            with patch.object(fault.hot, 'request', return_value=(*guest, '')):
                return fault.access(18121, buyer, seller, admin)

        self.assertEqual(verify(), 7)
        for role in ('guest', 'customer', 'merchant', 'mismatch'):
            for response in [(200, METRICS), (401 if role == 'guest' else 403, dict(l2Errors=4))]:
                with self.subTest(role=role, status=response[0]), self.assertRaises(ValueError):
                    verify(**{role: response})

    def test_metrics_reject_unexpected_fields_partial_samples_and_invalid_counters(self):
        self.assertEqual(fault.snapshot(METRICS), METRICS)
        for update in [dict(redisUrl='private'), dict(mode='local'), dict(l2Errors=True),
                       dict(l2Hits=-1), dict(l1Entries=1.0), dict(dbLoads=None)]:
            with self.subTest(update=update), self.assertRaises(ValueError):
                fault.snapshot(METRICS | update)
        with self.assertRaises(ValueError):
            fault.snapshot({k: v for k, v in METRICS.items() if k != 'l2Errors'})

    def test_failure_logs_are_redacted_and_wrong_targets_never_reach_business_writes(self):
        for port, flags, db, phase in [
            (18121, [], '3308', 'arguments'),
            (8080, ['--isolated-test-db'], '3308', 'arguments'),
            (18121, ['--isolated-test-db', '--timeout', '0'], '3308', 'arguments'),
            (18121, ['--isolated-test-db'], '3306', 'database'),
            (18121, ['--isolated-test-db'], '3308', 'identity'),
        ]:
            out = StringIO()
            with redirect_stdout(out), redirect_stderr(out), patch.object(fault.hot, 'sql', return_value=db), \
                    patch.object(fault.hot, 'verify_instance', side_effect=ValueError('private')), \
                    patch.object(fault, 'run', side_effect=AssertionError) as writes:
                status = fault.main(['--port', str(port), '--client-config', __file__,
                                     '--mysql', 'private', *flags])
            writes.assert_not_called()
            self.assertNotIn('private', out.getvalue())
            self.assertEqual(status, 1)
            result = json.loads(out.getvalue())
            self.assertEqual(result['phase'], phase)
            self.assertFalse(result['passed'])

    def test_outage_needs_fresh_error_and_database_fallback_then_new_l2_hit(self):
        down = METRICS | dict(l2Errors=2, dbLoads=7)
        back = down | dict(l2Hits=5)
        with patch.object(fault, 'sleep'):
            samples = iter([METRICS, METRICS | dict(l2Errors=2), down])
            self.assertEqual(fault.wait_transition(150, METRICS, lambda: next(samples), 'down'), down)
            samples = iter([down, down | dict(l1Hits=15), back])
            self.assertEqual(fault.wait_transition(150, down, lambda: next(samples), 'up'), back)

    def test_polling_is_bounded_and_never_retries_a_stale_read(self):
        with patch.object(fault, 'sleep'), patch.object(fault, 'monotonic', side_effect=[0, 0, 20, 20]):
            with self.assertRaises(TimeoutError):
                fault.wait_transition(10, METRICS, lambda: METRICS, 'up')
        with patch.object(fault, 'sleep'), patch.object(fault, 'monotonic', side_effect=[0, 0, 20, 20]):
            with self.assertRaises(TimeoutError):
                fault.wait_transition(10, METRICS, lambda: METRICS | dict(l2Hits=5), 'up')
        with patch.object(fault, 'sleep'), self.assertRaises(ValueError):
            fault.wait_transition(10, METRICS, Mock(side_effect=ValueError('stale')), 'up')

    def test_each_catalog_view_must_agree_with_committed_state(self):
        category = dict(categoryId=41, categoryName='新分类')
        item = dict(productId=7, productName='样品', unitPrice=2.5, stockQty=1, editVersion=3, **category)
        page = dict(page=1, pageSize=24, total=1, items=[item])
        stale = item | dict(stockQty=3)
        empty = dict(page=1, pageSize=24, total=0, items=[])
        listing = fault.Listing(7, '样品', 41, 2.5, 1)

        def read(detail=(200, item), first=page, available=page, categories=(category,), expected=listing):
            client = Mock()
            client.send.return_value = detail
            client.check.side_effect = [first, available, list(categories)]
            return expected.read(client, category)

        self.assertEqual(read(), item)
        for change in [dict(detail=(200, stale)), dict(detail=(404, {})),
                       dict(first=page | dict(items=[stale])), dict(first=page | dict(total=0)),
                       dict(available=empty), dict(categories=[])]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                read(**change)
        out = fault.Listing(7, '样品', 41, 2.5, 0)
        zero = item | dict(stockQty=0)
        zero_page = page | dict(items=[zero])
        read((200, zero), zero_page, empty, expected=out)
        with self.assertRaises(ValueError):
            read((200, zero), zero_page, zero_page, expected=out)
        hidden = fault.Listing(7, '样品', 41, 2.5, 1, False)
        read((404, {}), empty, empty, [], hidden)
        for status, categories in [(200, []), (500, []), (404, [category])]:
            with self.assertRaises(ValueError):
                read((status, item), empty, empty, categories, hidden)


if __name__ == '__main__':
    unittest.main()
