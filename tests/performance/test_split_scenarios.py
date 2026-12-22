"""Check the fixed audience independently of event delivery and the final public stock."""
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import capacity
import capacity_monitor as monitor
from test_capacity_monitor import UID, sample


class SplitScenarios(unittest.TestCase):
    def test_count_with_pinned_first_viewer_and_last_short_page(self):
        ids = list(range(1002))
        self.assertEqual(capacity.audience(10000, ids, 801, 800),
                         dict(initialRequired=239, followupRequired=239))
        self.assertEqual(capacity.audience(10000, ids, 1001, 0),
                         dict(initialRequired=239, followupRequired=238))
        with self.assertRaises(ValueError):
            capacity.audience(10000, ids, 801, 1002)

    def test_reconciliation_also_checks_last_catalog_page(self):
        args = SimpleNamespace(port=18211, app_host='10.0.0.1')
        ids = list(range(1002))
        page = dict(page=34, total=1002, items=[
            dict(productId=i, stockQty=2500 if i == 800 else 2) for i in ids[792:816]])
        with patch.object(capacity, 'fetch', return_value=(page, 2)) as get:
            self.assertTrue(capacity.final_catalog(args, 'qa', ids, 800, 801, 2500))
            get.assert_called_once_with(18211, '/products/page?keyword=qa&page=34&includeCategories=true',
                                        app_host='10.0.0.1')
            for key, value in [('stockQty', 2499), ('productId', 801)]:
                page['items'][8][key] = value
                self.assertFalse(capacity.final_catalog(args, 'qa', ids, 800, 801, 2500))
                page['items'][8]['stockQty'] = 2500

    def test_correlated_sample_is_numeric_and_excludes_credentials_and_uuid(self):
        series = monitor.Aggregate(10000, minimum_mib=320, server_uuid=UID)
        series.observe(0, *sample(0))
        series.observe(1000, *sample(1))
        point = series.point()
        self.assertEqual((point['sampledAt'], point['availableMiB'], point['poolPending']),
                         (101000, 599, 1))
        self.assertEqual(point['Innodb_row_lock_waits'], 17)
        self.assertNotIn('uuid', point)
        self.assertTrue(all(type(v) in (int, float) or v is None for v in point.values()))
