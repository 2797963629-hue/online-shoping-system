"""Offline storefront evidence checks. No network, fixtures, or database access."""
import json
from pathlib import Path
import subprocess
import sys
import unittest


SCRIPT = Path(__file__).with_name('strict_evidence.py')


def metric(count):
    return dict(count=count, p50=20, p95=300, p99=1000)


def sample(users=200, seconds=60):
    # Hand-counted operation totals for the driver's four staggered buyer slots.
    profile, page, detail, buyers, adds = {
        200: (390, 356, 354, 10, 40),
        10000: (19375, 17875, 17750, 500, 2000),
    }[users]
    n = seconds // 60
    paid = buyers * n
    expected = [buyers, paid, paid, users // 2 if seconds == 1800 else users - paid, adds]
    minutes = [dict(minute=m, base=metric(users * 6), refresh=metric(users * (2 if m == 1 else 1)),
                    batches=users * (2 if m == 1 else 1), confirmed=buyers, added=adds,
                    notifications=buyers * 6, followup=users, passed=True)
               for m in range(1, n + 1)]
    batches = users * (n + 1)
    operations = dict(profile=profile, page=page, detail=detail, order=buyers,
                      pay=buyers, add=adds, cart=adds)
    return [
        dict(visible=1000, inserted=1003, image_storage_bytes=14353333),
        *(dict(accounts=k) for k in range(1000, users + 1, 1000)),
        dict(accounts=users, setup_seconds=16.25),
        dict(ready=users, disconnected=0, minFree=640),
        dict(phase='change', at_ms=2000.25),
        dict(ready=users, pulse=users, disconnected=0, notifications=buyers * 6 * n,
             mismatches=0, minFree=320),
        *(dict(name=name, **metric(count * n)) for name, count in operations.items()),
        dict(accounts=users, planned=users * 6 * n, peak=384, overall=metric(users * 6 * n),
             errors=0, failures={}, confirmed=paid, minutes=minutes, stagger='candidate',
             catalog=dict(events=2 * batches, covered=2 * batches, initial=users, followup=users * n,
                          batches=batches, pending=0, tail=1, tailDue=0, stockChecks=25),
             push=metric(users), refresh=metric(batches), pushToStart=metric(users),
             startToRead=metric(users), refreshStarts=dict(all=batches, initial=users, later=users * n),
             refreshPeak1s=dict(all=200, initial=200, later=180),
             restockToRead=dict(metric(users), p99=1500), restockToStock=metric(5),
             initialRefresh=metric(users), laterRefresh=metric(users * n),
             elapsed_seconds=seconds + .02, passed=True),
        dict(db_queries=500, rows_examined=90000, db_ms=500.52),
        dict(phase='reconciliation', expected=expected.copy(), actual=expected.copy(),
             buyers_payments_reserves_stock_carts=expected.copy(), invalid_buyers=0, invalid_carts=0,
             reserve_rows=paid, receipt_rows=paid, receipts_match=True, reconciled=True, passed=True),
        dict(cleaned=1003),
    ]


def lines(rows):
    return ''.join(json.dumps(row) + '\n' for row in rows)


class StrictEvidence(unittest.TestCase):
    def test_private_setup_counts_are_separate_from_measured_traffic(self):
        from strict_evidence import assess
        rows = sample()
        setup = next(row for row in rows if 'setup_seconds' in row)
        setup.update(keepAliveProfiles=7, sellerKeepAliveProfiles=0)
        def collect():
            return assess(lines(rows).splitlines(), 200, 60)
        result = collect()
        self.assertEqual(result['setup']['keepAliveProfiles'], 7)
        self.assertEqual(result['setup']['sellerKeepAliveProfiles'], 0)
        self.assertEqual(result['overall']['count'], 1200)
        self.assertTrue(result['passed'])
        setup['sellerKeepAliveProfiles'] = -1
        self.assertFalse(collect()['passed'])

    def cli(self, raw, code, users=200, seconds=60, *options):
        proc = subprocess.run([sys.executable, '-B', str(SCRIPT), '--seconds', str(seconds),
                               '--users', str(users), *options], capture_output=True, input=raw, text=True)
        self.assertEqual(proc.returncode, code, proc.stderr)
        self.assertNotIn('private-secret', proc.stderr + proc.stdout)
        if code != 2:
            self.assertEqual(len(proc.stdout.splitlines()), 1)
            result = json.loads(proc.stdout)
            self.assertIs(result['passed'], code == 0)
            self.assertEqual(bool(result['issues']), code != 0)
            self.assertEqual(all(result['checks'].values()), code == 0)
            return result

    def test_boundary_pass_and_safe_output(self):
        for users, seconds in ((200, 60), (10000, 180), (10000, 900), (10000, 1800)):
            with self.subTest(users=users, seconds=seconds):
                rows = sample(users, seconds)
                rows[-4]['overall']['untrusted'] = rows[-2]['unknown'] = 'private-secret'
                rows[-4]['minutes'][0]['ignored'] = 'private-secret'
                if users == 200:
                    rows.insert(0, dict(ok=True, memory_guard='load_host_only'))
                data = self.cli(lines(rows), 0, users, seconds)
                self.assertEqual(data['database_verification'], 'external_required')
                self.assertEqual(data['overall']['count'], users * seconds // 10)
                self.assertEqual(data['confirmed'], users * seconds // 1200)
                self.assertEqual(data['minutes'][-1]['minute'], seconds // 60)
                self.assertEqual(data['restockToRead']['p99'], 1500)
                self.assertEqual(data['reconciliation']['actual'], rows[-2]['actual'])

    def test_half_hour_checks_late_minutes_and_positive_stock_independently(self):
        rows = sample(10000, 1800)
        rows[-4].update(workers=2, sockets=384, limit=2048)
        options = ('--workers', '2', '--sockets', '384', '--limit', '2048')
        proof = self.cli(lines(rows), 0, 10000, 1800, *options)
        self.assertEqual(proof['reconciliation']['actual'], [500, 15000, 15000, 5000, 2000])
        self.assertEqual(proof['stream']['notifications'], 90000)
        self.assertEqual(proof['catalog']['followup'], 300000)
        rows[-4]['minutes'][28]['followup'] -= 1
        rows[-4]['minutes'][29]['refresh']['p99'] = 1001
        for field in ('expected', 'actual', 'buyers_payments_reserves_stock_carts'):
            rows[-2][field][3] = -5000
        proof = self.cli(lines(rows), 1, 10000, 1800, *options)
        for path in ('minutes.29.followup', 'minutes.30.refresh.p99', 'reconciliation.actual'):
            self.assertIn(path, proof['issues'])

    def test_warm_reads_are_opt_in_and_excluded_from_measured_counts(self):
        rows = sample(10000, 1800)
        setup = next(row for row in rows if 'setup_seconds' in row)
        rows[-4].update(workers=2, sockets=384, limit=4096, peak=4096)
        options = ('--workers', '2', '--sockets', '384', '--limit', '4096')
        baseline = self.cli(lines(rows), 0, 10000, 1800, *options)
        self.cli(lines(rows), 1, 10000, 1800, *options, '--warm-reads')
        setup.update(warmProfiles=10000, warmPages=10000, warmSeconds=12.37)
        self.assertEqual(self.cli(lines(rows), 0, 10000, 1800, *options), baseline)
        warmed = self.cli(lines(rows), 0, 10000, 1800, *options, '--warm-reads')
        self.assertEqual(warmed.pop('setup'), setup)
        baseline.pop('setup')
        self.assertEqual(warmed, baseline)
        rows[-4]['overall']['count'] += 20000
        self.cli(lines(rows), 1, 10000, 1800, *options, '--warm-reads')

    def test_warm_setup_requires_one_profile_and_page_per_user_and_positive_duration(self):
        rows = sample()
        setup = rows[1]
        setup.update(warmProfiles=200, warmPages=200, warmSeconds=.01)
        self.cli(lines(rows), 0, 200, 60, '--warm-reads')
        for key, bad in (('warmProfiles', 199), ('warmProfiles', True), ('warmPages', 201),
                         ('warmPages', 200.0), ('warmSeconds', 0), ('warmSeconds', -1),
                         ('warmSeconds', True), ('warmSeconds', 'private-secret')):
            with self.subTest(key=key, bad=bad):
                old = setup[key]
                setup[key] = bad
                proof = self.cli(lines(rows), 1, 200, 60, '--warm-reads')
                self.assertIn('registration.' + key, proof['issues'])
                setup[key] = old

    def test_keeps_numeric_evidence_when_latency_hides_a_drop(self):
        rows = sample()
        load = rows[-4]
        load.update(failures={'refresh-dropped': 33, 'private-secret': 1}, errors=35, passed=False)
        load['catalog'].update(initial=167, covered=767)
        load['minutes'][0]['refresh']['count'] = load['refresh']['count'] = 367
        rows[-2]['passed'] = False
        data = self.cli(lines(rows), 1)
        self.assertEqual(data['catalog']['initial'], 167)
        self.assertEqual(data['failures'], {'refresh-dropped': 33})
        self.assertEqual(data['minutes'][0]['refresh']['count'], 367)
        self.assertFalse(data['minutes'][0]['evidence_passed'])
        self.assertTrue(data['reconciliation']['reconciled'])
        self.assertTrue(data['checks']['reconciliation'])
        self.assertFalse(data['reconciliation']['passed'])

    def test_incomplete_or_spliced_runs_do_not_pass(self):
        rows = sample()
        for data in ([], rows[1:], rows[:-1], rows + rows, rows[:5] + rows[6:],
                     rows + [dict(error='private-secret')], [dict(ok=False)] + rows,
                     rows[:4] + rows[3:], rows[:2] + rows[3:5][::-1] + rows[2:3] + rows[5:]):
            self.cli(lines(data), 1)
        for bad in ('private-secret', '[]', 'null', '{"a":1,"a":2}'):
            self.cli(lines(rows) + bad, 1)
        self.cli(lines(rows).replace('"errors": 0', '"errors": 1, "errors": 0'), 1)
        rows[-2]['unknown'] = float('nan')
        self.cli(lines(rows), 1)

    def test_invalid_workload_is_rejected(self):
        for users, seconds in ((180, 60), (201, 60), (10020, 60), (200, 120), (10000, 1799), (10000, 1801)):
            self.cli('', 2, users, seconds)
        self.cli(lines(sample()), 1, 10000, 900)

    def test_early_sse_failure_keeps_only_safe_handshake_diagnostics(self):
        for error in ('sse-HTTP-503', 'sse-closed-before-ready', 'sse-ECONNRESET', 'sse-ENETUNREACH',
                      'sse-invalid-status', 'sse-private-secret'):
            rows = [dict(error=error, attempted=50, expected=5000, ready=49, readyScope='worker',
                         disconnected=1, raw='private-secret', accounts=10000)]
            data = self.cli(lines(rows), 1, 10000, 180)
            self.assertIn('driver.interrupted', data['issues'])
            if 'secret' in error:
                self.assertNotIn('handshake', data)
            else:
                self.assertEqual(data['handshake'], dict(reason=error, scope='worker',
                                                       ready=49, attempted=50, disconnected=1, expected=5000))

    def test_live_sse_error_can_never_pass_as_healthy(self):
        rows = sample()
        stream = next(r for r in rows if 'pulse' in r)
        stream['streamError'] = 'sse-EHOSTUNREACH'
        data = self.cli(lines(rows), 1)
        self.assertIn('sse.streamError', data['issues'])
        self.assertEqual(data['stream']['streamError'], 'sse-EHOSTUNREACH')
        stream['streamError'] = 'private-secret'
        self.assertNotIn('streamError', self.cli(lines(rows), 1)['stream'])

    def test_resource_abort_preserves_stop_measurement_without_success(self):
        rows = sample(10000, 900)
        rows[14:-3] = [dict(error='free-memory-under-320-MiB', minFree=317, accounts=10000,
                            passed=False, elapsed_seconds=611.506)]
        data = self.cli(lines(rows), 1, 10000, 900)
        self.assertEqual(data['minFree'], 317)
        self.assertEqual(data['elapsed_seconds'], 611.506)

    def test_limit_and_optional_account_progress(self):
        rows = sample(10000, 180)
        del rows[1:11]
        rows[-4]['peak'] = 768
        self.cli(lines(rows), 1, 10000, 180)
        self.cli(lines(rows), 0, 10000, 180, '--limit', '768')
        rows[-4]['limit'] = 1536
        self.cli(lines(rows), 1, 10000, 180, '--limit', '768')

    def test_worker_run_requires_matching_reported_budgets(self):
        options = ('--workers', '2', '--sockets', '384', '--limit', '2048')
        expected = dict(workers=2, sockets=384, limit=2048)
        for seconds in (180, 900):
            rows = sample(10000, seconds)
            self.cli(lines(rows), 1, 10000, seconds, *options)
            rows[-4].update(expected, peak=2048)
            result = self.cli(lines(rows), 0, 10000, seconds, *options)
            self.assertEqual(result['driver_config'], expected)
        for key, wrong in (('workers', 1), ('sockets', 192), ('limit', 1536),
                           ('workers', 2.0), ('sockets', 'private-secret')):
            with self.subTest(key=key, value=wrong):
                rows[-4][key] = wrong
                result = self.cli(lines(rows), 1, 10000, 900, *options)
                self.assertIn('driver.' + key, result['issues'])
                del rows[-4][key]
                self.cli(lines(rows), 1, 10000, 900, *options)
                rows[-4][key] = expected[key]
        rows[-4]['peak'] = 2049
        self.cli(lines(rows), 1, 10000, 900, *options)

    def test_worker_settings_must_be_complete_and_supported_by_driver(self):
        for options in (('--workers', '2'), ('--sockets', '384'),
                        ('--workers', '3', '--sockets', '384'),
                        ('--workers', '2', '--sockets', '1'),
                        ('--workers', '2', '--sockets', '65536'),
                        ('--workers', '2', '--sockets', '384', '--limit', '1')):
            self.cli('', 2, 10000, 180, *options)

    def test_initial_reads_cannot_be_reported_in_later_minutes(self):
        rows = sample(10000, 180)
        first, second = rows[-4]['minutes'][:2]
        first['batches'] = first['refresh']['count'] = 9999
        second['batches'] = second['refresh']['count'] = 20001
        result = self.cli(lines(rows), 1, 10000, 180)
        self.assertFalse(result['minutes'][0]['evidence_passed'])

    def test_contradictory_aggregates_below_thresholds(self):
        for key in ('refresh', 'overall'):
            rows = sample(seconds=180)
            rows[-4][key]['p95'] = 299
            self.cli(lines(rows), 1, 200, 180)
        rows = sample()
        rows[-4]['restockToRead']['p99'] = 9000
        self.cli(lines(rows), 1)

    def test_historical_worker_clock_starts_at_planned_not_actual_change(self):
        rows = sample()
        rows[3]['at_ms'] = 2011
        rows[-4]['restockToRead']['p99'] = 7999
        self.cli(lines(rows), 0)

    def test_current_worker_clock_uses_actual_change_for_initial_cutoff(self):
        rows = sample(10000, 180)
        change = next(row for row in rows if row.get('phase') == 'change')
        change['at_ms'] = 2011
        rows[-4].update(workers=2, sockets=384, limit=2048)
        options = ('--workers', '2', '--sockets', '384', '--limit', '2048')
        rows[-4]['restockToRead']['p99'] = 7999
        self.cli(lines(rows), 1, 10000, 180, *options)
        rows[-4]['restockToRead']['p99'] = 7989
        self.cli(lines(rows), 0, 10000, 180, *options)

    def test_error_classification_does_not_echo_unknown_reasons(self):
        rows = sample()
        rows[-4]['failures'] = {'order-ETIMEDOUT': 4, 'stream-missing-private': 2,
                                'private-secret': 4, 'order-timeout': 'private-secret'}
        data = self.cli(lines(rows), 1)
        self.assertEqual(data['failures'], {'order-ETIMEDOUT': 4, 'stream-missing-private': 2})

    def test_true_flags_are_insufficient(self):
        # Change one field, retaining every other field (including the driver's verdict).
        for path, bad in [
                ('0.visible', 999), ('0.inserted', 1), ('0.image_storage_bytes', 0),
                ('1.accounts', 201), ('1.setup_seconds', -1), ('2.ready', 199),
                ('2.disconnected', 1), ('3.at_ms', 10001), ('4.pulse', 199),
                ('4.ready', 198), ('4.notifications', 58), ('4.disconnected', 1),
                ('4.mismatches', False), ('4.minFree', 319), ('5.name', 'page'),
                ('6.count', 355), ('7.p50', 301), ('9.count', 11),
                ('-4.accounts', 180), ('-4.planned', 3599), ('-4.overall.count', 3599),
                ('-4.overall.p95', 300.01), ('-4.refresh.p99', 1000.01),
                ('-4.overall.p50', 'private-secret'), ('-4.refresh.count', 799),
                ('-4.errors', 1), ('-4.failures', {'pay-dropped': 1}),
                ('-4.confirmed', 29), ('-4.peak', 385), ('-4.elapsed_seconds', 179),
                ('-4.minutes.1.base.p95', 301), ('-4.minutes.1.refresh.p99', 1001),
                ('-4.minutes.1.minute', 1), ('-4.minutes.1.batches', 199),
                ('-4.minutes.1.confirmed', 11), ('-4.minutes.1.added', 39),
                ('-4.minutes.1.notifications', 59), ('-4.minutes.1.followup', 199),
                ('-4.minutes.1.passed', 1), ('-4.minutes.2.base.count', 1199),
                ('-4.minutes.2.refresh.count', 199), ('-4.catalog.covered', 1599),
                ('-4.catalog.batches', 799), ('-4.catalog.initial', 199),
                ('-4.catalog.pending', 1), ('-4.catalog.followup', 599),
                ('-4.catalog.stockChecks', 0), ('-4.push.count', 199),
                ('-4.pushToStart.count', 199), ('-4.startToRead.count', 199),
                ('-4.refreshStarts.initial', 199), ('-4.refreshStarts.later', 599),
                ('-4.refreshPeak1s.all', 0), ('-4.restockToStock.count', 0),
                ('-4.restockToRead.count', 199), ('-4.initialRefresh.count', 199),
                ('-4.laterRefresh.count', 599), ('-4.passed', False),
                ('-3.db_ms', float('inf')), ('-2.receipt_rows', 29),
                ('-2.reserve_rows', 29), ('-2.actual.3', 199), ('-2.expected.1', 29),
                ('-2.buyers_payments_reserves_stock_carts.4', 39), ('-2.invalid_buyers', 1),
                ('-2.invalid_carts', 1), ('-2.receipts_match', 1), ('-2.reconciled', False),
                ('-2.passed', False), ('-1.cleaned', 1000)]:
            with self.subTest(path=path):
                rows = sample(seconds=180)
                target = rows
                *prefix, field = path.split('.')
                for key in prefix:
                    target = target[int(key) if isinstance(target, list) else key]
                target[int(field) if isinstance(target, list) else field] = bad
                self.cli(lines(rows), 1, 200, 180)


if __name__ == '__main__':
    unittest.main()
