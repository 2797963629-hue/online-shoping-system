"""Offline A/B separation and fixed-page coverage for the precise storefront run."""
import json
import subprocess
import sys
import unittest

from strict_evidence import assess
from test_strict_evidence import SCRIPT, lines, metric, sample


def precise_sample(users=10000, seconds=180, required=239):
    rows = sample(users, seconds)
    setup = next(row for row in rows if 'setup_seconds' in row)
    setup.update(warmProfiles=users, warmPages=users, warmSeconds=2.1,
                 keepAliveProfiles=0, sellerKeepAliveProfiles=0)
    change = next(row for row in rows if row.get('phase') == 'change')
    change.update(initialRequired=required, followupRequired=required)
    rows[-2]['finalCatalog'] = True
    load = rows[-4]
    n = seconds // 60
    # One extra, conservative read outside the affected page. Each other
    # read coalesced two notifications, so skipped and batched are distinct.
    stock = required * (n + 1)
    batches = stock + 1
    events = stock * 2 + 1
    received = users * (n + 1) * 2
    load.update(workers=2, sockets=192, limit=384, isolated=True,
                precise=dict(initialRequired=required, followupRequired=required,
                             restockRecipients=users, finalStockReaders=required,
                             received=received, skipped=received-events, fallbacks=1,
                             updateMs=dict(count=batches, p50=400, p95=780, p99=1333)),
                refresh=metric(batches), laterRefresh=metric(batches-required),
                refreshStarts=dict(all=batches, initial=required, later=batches-required),
                refreshPeak1s=dict(all=required, initial=required, later=required))
    for key in ('push', 'pushToStart', 'startToRead', 'restockToRead', 'restockToStock', 'initialRefresh'):
        load[key] = metric(required)
    load['catalog'].update(events=events, covered=events, batches=batches,
                           initial=required, followup=required*n, stockChecks=stock)
    for minute in load['minutes']:
        count = required * 2 + 1 if minute['minute'] == 1 else required
        minute.update(batches=count, refresh=metric(count), followup=required)
    return rows


class PreciseEvidence(unittest.TestCase):
    def collect(self, rows):
        return assess(lines(rows).splitlines(), 10000, 180, precise=True)

    def test_default_mode_refuses_mixed_evidence_without_changing_old_output(self):
        for field in ('precise', 'initialRequired', 'followupRequired'):
            with self.subTest(field=field):
                rows = sample()
                original = assess(lines(rows).splitlines(), 200, 60)
                self.assertTrue(original['passed'])
                self.assertNotIn('precise', original)
                row = rows[-4] if field == 'precise' else rows[3]
                row[field] = None
                self.assertFalse(assess(lines(rows).splitlines(), 200, 60)['passed'])

    def test_precise_markers_are_only_valid_at_their_own_stage(self):
        for field in ('precise', 'initialRequired', 'followupRequired'):
            with self.subTest(field=field):
                rows = precise_sample()
                rows[-2][field] = 'private-secret'
                self.assertFalse(self.collect(rows)['passed'])
                rows = sample()
                rows[1][field] = None
                self.assertFalse(assess(lines(rows).splitlines(), 200, 60)['passed'])

    def test_precise_cli_requires_affected_page_coverage_only(self):
        for users, seconds, required in ((200, 60, 5), (10000, 900, 239), (10000, 1800, 239)):
            with self.subTest(users=users, seconds=seconds):
                rows = precise_sample(users, seconds, required)
                proc = subprocess.run([sys.executable, '-B', str(SCRIPT), '--seconds', str(seconds),
                                       '--users', str(users), '--precise', '--workers', '2',
                                       '--sockets', '192', '--warm-reads'],
                                      capture_output=True, input=lines(rows), text=True)
                self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)
                result = json.loads(proc.stdout)
                self.assertTrue(result['passed'])
                self.assertIs(result['isolated'], True)
                self.assertEqual(result['precise'], rows[-4]['precise'])
                self.assertEqual(result['catalog']['initial'], required)
                self.assertEqual(result['catalog']['followup'], required * (seconds // 60))
                self.assertEqual(result['overall']['count'], users * seconds // 10)
                self.assertEqual(result['database_verification'], 'external_required')

    def test_isolation_requires_an_explicit_driver_marker_and_never_changes_legacy_output(self):
        for mode in ('full', 'precise'):
            rows = precise_sample() if mode == 'precise' else sample(10000, 180)
            def collect():
                return assess(lines(rows).splitlines(), 10000, 180, isolate=mode == 'full',
                              precise=mode == 'precise')
            for bad in (None, False, 1, 'true'):
                with self.subTest(mode=mode, bad=bad):
                    if bad is None:
                        rows[-4].pop('isolated', None)
                    else:
                        rows[-4]['isolated'] = bad
                    self.assertFalse(collect()['passed'])
            rows[-4]['isolated'] = True
            result = collect()
            self.assertTrue(result['passed'])
            self.assertIs(result['isolated'], True)
        legacy = assess(lines(sample()).splitlines(), 200, 60)
        self.assertNotIn('isolated', legacy)

    def test_precise_checks_all_notification_recipients_and_final_readers(self):
        for name, count in (('restockRecipients', 10000), ('finalStockReaders', 239)):
            for bad in (count-1, count+1, float(count), True, None):
                with self.subTest(name=name, bad=bad):
                    rows = precise_sample()
                    rows[-4]['precise'][name] = bad
                    result = self.collect(rows)
                    self.assertFalse(result['passed'])
                    self.assertIn('precise.' + name, result['issues'])

    def test_both_producers_must_match_the_fixed_audience_even_if_they_agree(self):
        for required in (0, 238, 240, 10000):
            with self.subTest(required=required):
                result = self.collect(precise_sample(required=required))
                self.assertFalse(result['passed'])
                self.assertFalse(result['checks']['precise'])
        for key in ('initialRequired', 'followupRequired'):
            for producer in ('change', 'load'):
                for bad in (None, 238, 239.0, True, 'private-secret'):
                    with self.subTest(key=key, producer=producer, bad=bad):
                        rows = precise_sample()
                        change = next(row for row in rows if row.get('phase') == 'change')
                        source = change if producer == 'change' else rows[-4]['precise']
                        if bad is None:
                            del source[key]
                        else:
                            source[key] = bad
                        result = self.collect(rows)
                        self.assertFalse(result['passed'])
                        self.assertNotIn('private-secret', json.dumps(result))

    def test_precise_requires_a_full_setup_and_cannot_credit_preparation(self):
        for key in ('warmProfiles', 'warmPages', 'warmSeconds', 'keepAliveProfiles',
                    'sellerKeepAliveProfiles'):
            with self.subTest(key=key):
                rows = precise_sample()
                setup = next(row for row in rows if 'setup_seconds' in row)
                del setup[key]
                self.assertFalse(self.collect(rows)['passed'])
        rows = precise_sample()
        setup = next(row for row in rows if 'setup_seconds' in row)
        del setup['sellerKeepAliveProfiles'], setup['keepAliveProfiles']
        self.assertFalse(self.collect(rows)['passed'])
        setup.update(keepAliveProfiles=5, sellerKeepAliveProfiles=2, warmProfiles=9999)
        self.assertFalse(self.collect(rows)['passed'])
        setup['warmProfiles'] = 10000
        result = self.collect(rows)
        self.assertEqual(result['setup'], setup)
        self.assertEqual(result['overall']['count'], 180000)
        self.assertTrue(result['passed'])

    def test_missing_or_untrusted_aggregate_never_downgrades_to_default(self):
        for value in (None, True, [], 'private-secret', {}):
            with self.subTest(value=value):
                rows = precise_sample()
                if value is None:
                    del rows[-4]['precise']
                else:
                    rows[-4]['precise'] = value
                result = self.collect(rows)
                self.assertIn('precise', result)
                self.assertFalse(result['passed'])
                self.assertNotIn('private-secret', json.dumps(result))
        self.assertFalse(self.collect(sample(10000, 180))['passed'])

    def test_final_http_catalog_must_match_the_database_in_precise_mode(self):
        for bad in (None, False, 1, 'private-secret'):
            with self.subTest(bad=bad):
                rows = precise_sample()
                if bad is None:
                    del rows[-2]['finalCatalog']
                else:
                    rows[-2]['finalCatalog'] = bad
                result = self.collect(rows)
                self.assertFalse(result['passed'])
                self.assertIn('reconciliation.finalCatalog', result['issues'])
                self.assertNotIn('private-secret', json.dumps(result))
        self.assertIs(self.collect(precise_sample())['reconciliation']['finalCatalog'], True)
        original = assess(lines(sample()).splitlines(), 200, 60)
        self.assertNotIn('finalCatalog', original['reconciliation'])

    def test_detects_inconsistent_notifications_or_update_latency(self):
        for bad in (dict(received=79999), dict(skipped=78086), dict(received=1913, skipped=0),
                    dict(received=9999, skipped=8086),
                    dict(skipped=-1, received=1912), dict(fallbacks=1914), dict(fallbacks=True),
                    dict(fallbacks=-1), dict(received=80000.0), dict(skipped=78087.0),
                    dict(updateMs=metric(956)), dict(updateMs=dict(metric(957), p95=19)),
                    dict(updateMs=dict(metric(957), p99='private-secret'))):
            with self.subTest(bad=bad):
                rows = precise_sample()
                rows[-4]['precise'].update(bad)
                result = self.collect(rows)
                self.assertFalse(result['passed'])
                self.assertNotIn('private-secret', json.dumps(result))

    def test_update_includes_refresh_and_first_reads_always_include_stock(self):
        for field in ('p50', 'p95', 'p99'):
            with self.subTest(field=field):
                rows = precise_sample()
                load = rows[-4]
                update = load['precise']['updateMs']
                update.update(metric(957))
                update[field] -= 1
                self.assertFalse(self.collect(rows)['passed'])
                update[field] += 1
                load['restockToStock'][field] += 1
                self.assertFalse(self.collect(rows)['passed'])

    def test_first_reads_require_trigger_stock_and_actual_change_clock(self):
        rows = precise_sample()
        load = rows[-4]
        load['restockToStock']['count'] = 238
        self.assertFalse(self.collect(rows)['passed'])
        load['restockToStock']['count'] = 239
        load['catalog']['stockChecks'] = 955
        self.assertFalse(self.collect(rows)['passed'])
        load['catalog']['stockChecks'] = 956
        for key in ('restockToRead', 'restockToStock'):
            load[key]['p99'] = 7999.76  # change was armed at 2000.25 ms
        self.assertFalse(self.collect(rows)['passed'])

    def test_precise_keeps_all_other_sse_latency_volume_and_receipt_gates(self):
        for group, key, value in (
                ('stream', 'disconnected', 1), ('catalog', 'initial', 238),
                ('catalog', 'followup', 716), ('catalog', 'covered', 1912),
                ('catalog', 'pending', 1), ('minute', 'followup', 238),
                ('refresh', 'p95', 300.01), ('base', 'p99', 1000.01),
                ('initialRefresh', 'count', 238), ('laterRefresh', 'count', 717),
                ('refreshStarts', 'initial', 238), ('overall', 'count', 200000),
                ('reconciliation', 'receipts_match', False), ('reconciliation', 'invalid_buyers', 1)):
            with self.subTest(group=group, key=key):
                rows = precise_sample()
                load = rows[-4]
                groups = dict(load, stream=next(row for row in rows if 'pulse' in row),
                              minute=load['minutes'][1], base=load['minutes'][2]['base'],
                              refresh=load['minutes'][1]['refresh'], reconciliation=rows[-2])
                groups[group][key] = value
                self.assertFalse(self.collect(rows)['passed'])


if __name__ == '__main__':
    unittest.main()
