"""The job summary must contain only numeric measurements from a complete run."""
import unittest
import capacity_summary as summary


class TestSummary(unittest.TestCase):
    def setUp(self):
        metrics = dict(count=180000, p95=11, p99=25, ignored="secret")
        self.rows = [dict(ready=10000, disconnected=0, minFree=620),
                     dict(ready=10000, disconnected=0, minFree=570, mismatches=0),
                     dict(planned=180000, overall=metrics, refresh=metrics, confirmed=1500,
                          push=dict(metrics, count=10000), restockToRead=dict(metrics, count=10000), refreshPeak1s=dict(all=4022),
                          errors=0, minutes=[dict(passed=True) for _ in range(3)], passed=True),
                     dict(phase="reconciliation", receipt_rows=1500,
                          receipts_match=True, reconciled=True, passed=True)]

    def test_whitelist(self):
        self.assertNotIn("secret", str(summary.extract(self.rows, 180)))
        self.assertEqual(summary.extract(self.rows, 180)["minFree"], 570)

    def test_do_not_report_a_partial_first_refresh(self):
        self.rows[2]['restockToRead']['count'] = 6525
        with self.assertRaises(ValueError):
            summary.extract(self.rows, 180)

    def test_incomplete(self):
        for data in (self.rows[:-1], self.rows[1:], self.rows + self.rows, []):
            with self.assertRaises(ValueError):
                summary.extract(data, 180)
        with self.assertRaises(ValueError):
            summary.extract(self.rows, 900)

    def test_half_hour_needs_a_single_complete_window_and_all_receipts(self):
        load, audit = self.rows[-2:]
        load.update(planned=1800000, confirmed=15000, minutes=[dict(passed=True) for _ in range(30)])
        load['overall']['count'] = 1800000
        audit['receipt_rows'] = 15000
        self.assertEqual(summary.extract(self.rows, 1800)['paid'], 15000)
        audit['receipt_rows'] -= 1
        with self.assertRaises(ValueError):
            summary.extract(self.rows, 1800)
        audit['receipt_rows'] += 1
        load['minutes'].pop()
        with self.assertRaises(ValueError):
            summary.extract(self.rows, 1800)

    def test_no_strings(self):
        self.rows[2]["overall"]["p99"] = "private"
        with self.assertRaises(ValueError):
            summary.extract(self.rows, 180)

    def test_no_false_success(self):
        for row, key in ((2, "passed"), (3, "receipts_match"), (3, "reconciled")):
            self.rows[row][key] = False
            with self.assertRaises(ValueError):
                summary.extract(self.rows, 180)
            self.rows[row][key] = True
