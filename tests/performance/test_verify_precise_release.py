"""Recheck strict A-run output on the controller without trusting its pass flag."""
from copy import deepcopy
import unittest

from strict_evidence import assess
from test_precise_evidence import precise_sample
from test_strict_evidence import lines
from test_verify_capacity_release import job, set_field
from verify_capacity_release import Rejected, verify_evidence


def evidence(seconds=180):
    rows = precise_sample(seconds=seconds)
    rows[-4].update(workers=2, sockets=384, limit=4096)
    return assess(lines(rows).splitlines(), 10000, seconds, 4096, 2, 384, warm_reads=True, precise=True)


class VerifyPreciseRelease(unittest.TestCase):
    def test_rechecks_each_actual_window_and_retains_the_original_summary_format(self):
        for seconds, paid, batches in ((180, 1500, 957), (900, 7500, 3825), (1800, 15000, 7410)):
            with self.subTest(seconds=seconds):
                proof = evidence(seconds)
                self.assertTrue(proof['passed'], proof['issues'])
                result = verify_evidence(proof, seconds, precise=True)
                self.assertEqual((result['ready'], result['paid']), (10000, paid))
                self.assertEqual(result['restockToRead']['count'], 239)
                self.assertEqual(result['refresh']['count'], batches)
                self.assertEqual(result['overall']['count'], seconds * 1000)

    def test_precise_and_full_coverage_cannot_be_substituted(self):
        full = job(180)
        for isolated in (False, True):
            proof = deepcopy(full['evidence'])
            if isolated:
                proof['isolated'] = True
            self.assertEqual(verify_evidence(proof, 180), full['summary'][0])
            with self.assertRaises(Rejected):
                verify_evidence(proof, 180, precise=True)
        with self.assertRaises(Rejected):
            verify_evidence(evidence(), 180)

    def reject(self, changes):
        valid = evidence()
        verify_evidence(valid, 180, precise=True)
        for path, value in changes:
            with self.subTest(field=path, value=value):
                changed = deepcopy(valid)
                set_field(changed, path, value)
                with self.assertRaises(Rejected):
                    verify_evidence(changed, 180, precise=True)

    def test_claimed_pass_does_not_override_coverage_inventory_or_latency(self):
        self.reject([
            ('isolated', 1), ('checks.precise', 1), ('setup.keepAliveProfiles', False),
            ('setup.sellerKeepAliveProfiles', 2**53), ('precise.initialRequired', 238),
            ('precise.followupRequired', 239.0), ('precise.restockRecipients', 9999),
            ('precise.finalStockReaders', 238), ('precise.received', 80001),
            ('precise.skipped', 0), ('precise.skipped', 78087.0),
            ('precise.fallbacks', 1914), ('precise.fallbacks', True),
            ('precise.updateMs.count', 956), ('precise.updateMs.p50', 19),
            ('precise.updateMs.p99', 999), ('catalog.stockChecks', 955),
            ('catalog.initial', 238), ('catalog.followup', 716), ('catalog.covered', 1912),
            ('restockToStock.count', 238), ('restockToStock.p95', 301),
            ('reconciliation.finalCatalog', 1), ('reconciliation.actual', [0]*5),
        ])

    def test_shared_per_minute_sse_and_transaction_checks_still_apply(self):
        self.reject([
            ('setup.warmPages', 9999), ('stream.streamError', 'sse-ready-timeout'),
            ('stream.notifications', 8999), ('stream.pulse', 9999), ('minFree', 319),
            ('operations.profile.count', 58124), ('peak', 4097), ('elapsed_seconds', 179),
            ('minutes.0.base.p95', 301), ('minutes.1.refresh.p99', 1001),
            ('minutes.2.followup', 238), ('refreshStarts.initial', 238), ('refreshPeak1s.initial', 240),
            ('laterRefresh.count', 717), ('initialRefresh.count', 238), ('push.count', 238),
            ('reconciliation.receipt_rows', 1499), ('reconciliation.receipts_match', False),
        ])

    def test_consistent_but_impossible_notification_arithmetic_is_rejected(self):
        for count in (1914, 2**53):
            with self.subTest(count=count):
                proof = evidence()
                proof['precise'].update(received=count, skipped=count-proof['catalog']['events'])
                with self.assertRaises(Rejected):
                    verify_evidence(proof, 180, precise=True)

    def test_missing_audience_evidence_or_wrong_container_cannot_bypass_checks(self):
        valid = evidence()
        for key in valid['precise']:
            proof = deepcopy(valid)
            del proof['precise'][key]
            with self.subTest(key=key), self.assertRaises(Rejected):
                verify_evidence(proof, 180, precise=True)
        self.reject([('checks', list(valid['checks'])), ('operations', []),
                     ('precise.updateMs', {}), ('precise.updateMs', [])])


if __name__ == '__main__':
    unittest.main()
