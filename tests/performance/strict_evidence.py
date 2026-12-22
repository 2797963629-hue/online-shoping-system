"""Validate one capacity.py --customers --streams --storefront JSONL stream.

The caller must also check the producer exit code and run verify_database.py.
This offline check can only compare the aggregates emitted by the driver.
"""
import argparse
import json
import math
import re
import sys


OPERATIONS = ('profile', 'page', 'detail', 'add', 'cart', 'order', 'pay')
ERROR_CLASSES = ('dropped', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EADDRINUSE',
                 'EMFILE', 'invalid-response', 'invalid-json', 'timeout', 'unexpected-error')
FAILURE_KEYS = ' '.join(f'{name}-{kind}' for name in (*OPERATIONS, 'refresh')
                        for kind in ERROR_CLASSES) + (
    ' stream-missing-private stream-unexpected-private stream-invalid-event')


def stream_reason(error):
    return isinstance(error, str) and re.fullmatch(
        r'sse-(?:HTTP-[1-5][0-9]{2}|closed-(?:before|after)-ready|ready-timeout|invalid-status|'
        r'content-type|socket-error|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EADDRINUSE|'
        r'EADDRNOTAVAIL|EMFILE|ENFILE|ENOBUFS|ENETUNREACH|EHOSTUNREACH|ECONNABORTED)', error)


def invalid_number(_):
    raise ValueError('nonstandard number')


def unique_object(pairs):
    row = dict(pairs)
    if len(row) != len(pairs):
        raise ValueError('duplicate key')
    return row


def fields(row, names, decimals=()):
    """Copy only named, nonnegative numbers. In particular, True is not a count."""
    result = {}
    for key in names.split():
        value = row.get(key) if isinstance(row, dict) else None
        numeric = type(value) is int or (
            key in decimals and type(value) is float and math.isfinite(value))
        result[key] = value if numeric and value >= 0 else None
    return result


def flag(row, key):
    value = row.get(key)
    return value if type(value) is bool else None


def records(lines, check):
    """Resolve phases independently so an interrupted run still reports its audit."""
    rows, stages = {}, []
    for line in lines:
        try:
            row = json.loads(line, object_pairs_hook=unique_object, parse_constant=invalid_number)
        except (ValueError, RecursionError):
            check('format.json', False)
            continue
        if not isinstance(row, dict):
            check('format.object', False)
            continue
        if 'error' in row:
            check('driver.interrupted', False)
            stage = 'abort'
        elif 'ok' in row:
            check('format.preflight', row['ok'] is True and row.get('memory_guard') == 'load_host_only')
            stage = 'preflight'
        elif 'visible' in row:
            stage = 'fixture'
        elif 'setup_seconds' in row:
            stage = 'setup'
        elif 'ready' in row:
            stage = 'stream' if 'pulse' in row else 'start'
        elif row.get('phase') in ('change', 'reconciliation'):
            stage = row['phase']
        elif row.get('name') in OPERATIONS:
            stage = row['name']
        elif 'overall' in row:
            stage = 'load'
        elif 'db_queries' in row:
            stage = 'sql'
        elif 'cleaned' in row:
            stage = 'cleanup'
        elif row.keys() == {'accounts'}:
            # Registration progress is optional. Only the final counts are authoritative.
            check('format.progress', stages and stages[-1] == 'fixture' and
                  type(row['accounts']) is int and row['accounts'] > 0)
            continue
        else:
            check('format.unknown', False)
            continue
        if stage in rows:
            check('format.duplicate', False)
            continue
        stages.append('operation' if stage in OPERATIONS else stage)
        rows[stage] = row
    expected = ['fixture', 'setup', 'start', 'change', 'stream', *(['operation'] * 7),
                'load', 'sql', 'reconciliation', 'cleanup']
    if 'preflight' in rows:
        expected.insert(0, 'preflight')
    check('format.phases', stages == expected)
    return rows


def operation_counts(users, repeats):
    # Each group of 20 substitutes 5 writes and 5 follow-ups for ordinary reads.
    # In slot 3 the follow-ups displace five profiles in cycle 5, leaving three
    # extra page reads and two extra details compared with the other slots.
    groups = users // 20
    last = groups // 4
    counts = dict(profile=2 * users - 5 * last, page=35 * groups + 3 * last,
                  detail=35 * groups + 2 * last, add=4 * groups, cart=4 * groups,
                  order=groups, pay=groups)
    return {name: count * repeats for name, count in counts.items()}


def assess(lines, users, seconds, limit=384, workers=None, sockets=None, warm_reads=False,
           precise=False, isolate=False):
    checks, issues = {}, []

    def check(path, valid):
        group = path.partition('.')[0]
        checks[group] = checks.get(group, True) and bool(valid)
        if not valid and path not in issues:
            issues.append(path)

    def metric(path, raw, count=None, timed=False):
        stat = fields(raw, 'count p50 p95 p99', ('p50', 'p95', 'p99'))
        total, median, p95, p99 = stat.values()
        check(path + '.count', total and (count is None or total == count))
        check(path + '.percentiles', None not in stat.values() and median <= p95 <= p99)
        if timed:
            check(path + '.p95', p95 is not None and p95 <= 300)
            check(path + '.p99', p99 is not None and p99 <= 1000)
        return stat

    rows = records(lines, check)
    isolate = isolate or precise
    required = 'initialRequired followupRequired'
    for stage, row in rows.items():
        if 'precise' in row and not (precise and stage == 'load'):
            check('precise.unexpected', False)
        if 'isolated' in row and not (isolate and stage == 'load'):
            check('driver.unexpectedIsolation', False)
        if any(k in row for k in required.split()) and not (precise and stage == 'change'):
            check('precise.unexpected', False)
    n = seconds // 60
    buyers, adds = users // 20, users // 5
    payments, planned = buyers * n, users * 6 * n
    result = dict(users=users, seconds=seconds, limit=limit, checks=checks, issues=issues,
                  database_verification='external_required')
    fixture = fields(rows.get('fixture'), 'visible inserted image_storage_bytes')
    fixture.update(fields(rows.get('cleanup'), 'cleaned'))
    result['fixture'] = fixture
    check('fixture.visible', fixture['visible'] == 1000)
    check('fixture.inserted', fixture['inserted'] == 1003)
    check('fixture.image_storage_bytes', fixture['image_storage_bytes'])
    check('fixture.cleaned', fixture['cleaned'] == 1003)
    sql = fields(rows.get('sql'), 'db_queries rows_examined db_ms', ('db_ms',))
    result['sql'] = sql
    check('sql.measurements', None not in sql.values())

    setup = fields(rows.get('setup'), 'accounts setup_seconds', ('setup_seconds',))
    # Additional session checks only run before the original measurement clock.
    extra = ('keepAliveProfiles', 'sellerKeepAliveProfiles')
    if precise or any(key in rows.get('setup', {}) for key in extra):
        setup.update(fields(rows.get('setup'), ' '.join(extra)))
        for key in extra:
            check('registration.' + key, setup[key] is not None and (not precise or setup[key] < 2**53))
    result['setup'] = setup
    check('registration.accounts', setup['accounts'] == users)
    check('registration.setup_seconds', setup['setup_seconds'])
    if warm_reads or precise:
        # Preparatory reads are never credited to the timed operation counts.
        setup.update(fields(rows.get('setup'), 'warmProfiles warmPages warmSeconds', ('warmSeconds',)))
        for key in ('warmProfiles', 'warmPages'):
            check('registration.' + key, setup[key] == users)
        check('registration.warmSeconds', (setup['warmSeconds'] or 0) > 0)
    start = fields(rows.get('start'), 'ready disconnected minFree')
    stream = fields(rows.get('stream'), 'ready disconnected minFree pulse mismatches notifications')
    result.update(start=start, stream=stream, minFree=stream['minFree'])
    if 'streamError' in rows.get('stream', {}):
        check('sse.streamError', False)
        error = rows['stream']['streamError']
        if stream_reason(error):
            stream['streamError'] = error
    for phase, values in (('start', start), ('end', stream)):
        check(f'sse.{phase}.ready', values['ready'] == users)
        check(f'sse.{phase}.disconnected', values['disconnected'] == 0)
        check(f'sse.{phase}.minFree', (values['minFree'] or 0) >= 320)
    check('sse.pulse', stream['pulse'] == users)
    check('sse.mismatches', stream['mismatches'] == 0)
    check('sse.notifications', stream['notifications'] == 6 * payments)
    change = fields(rows.get('change'), 'at_ms', ('at_ms',))['at_ms']
    result['change_at_ms'] = change
    check('catalog.change_at_ms', change is not None and 0 < change < 10000)

    load = rows.get('load', {})
    if isolate:
        result['isolated'] = flag(load, 'isolated')
        check('driver.isolated', result['isolated'] is True)
    result.update(fields(load, 'accounts planned peak errors confirmed elapsed_seconds', ('elapsed_seconds',)))
    result['driver_passed'] = flag(load, 'passed')
    result['stagger'] = load.get('stagger') if load.get('stagger') in ('candidate', 'legacy') else None
    check('registration.final', result['accounts'] == users)
    check('driver.planned', result['planned'] == planned)
    check('driver.peak', 0 < (result['peak'] or 0) <= limit)
    if workers is not None or sockets is not None:
        actual = fields(load, 'workers sockets limit')
        result['driver_config'] = actual
        for key, expected in (('workers', workers), ('sockets', sockets), ('limit', limit)):
            check('driver.' + key, expected is not None and actual[key] == expected)
    elif 'limit' in load:
        # Historical reports can omit the configuration and supply only a peak.
        check('driver.limit', fields(load, 'limit')['limit'] == limit)
    check('driver.stagger', result['stagger'])
    check('driver.elapsed_seconds', (result['elapsed_seconds'] or 0) >= seconds)
    check('driver.confirmed', result['confirmed'] == payments)
    check('driver.errors', result['errors'] == 0)
    check('driver.passed', result['driver_passed'] is True)
    failures = load.get('failures')
    check('driver.failures', failures == {})
    result['failures'] = {k: v for k, v in fields(failures, FAILURE_KEYS).items() if v is not None}
    if 'abort' in rows:
        abort = rows['abort']
        result.update(fields(abort, 'accounts minFree elapsed_seconds', ('elapsed_seconds',)))
        result['memory_guard_triggered'] = abort.get('error') == 'free-memory-under-320-MiB'
        error = abort.get('error')
        scope = abort.get('readyScope')
        if scope in ('all', 'worker') and stream_reason(error):
            result['handshake'] = dict(reason=error, scope=scope,
                                       **fields(abort, 'attempted expected ready disconnected'))

    result['operations'] = {name: metric('operations.' + name, rows.get(name), count)
                            for name, count in operation_counts(users, n).items()}
    result['overall'] = metric('overall', load.get('overall'), planned, timed=True)
    catalog = fields(load.get('catalog'),
                     'events covered initial followup batches pending tail tailDue stockChecks')
    result['catalog'] = catalog
    batches = catalog['batches'] or 0
    initial = followup = users
    if precise:
        # In the 1,002-product fixture both changed products occupy page 34
        # of 42. Customer zero is pinned to that page in addition to 33, 75, ...
        initial = followup = (users - 1 - 33) // 42 + 2
        change_counts = fields(rows.get('change'), required)
        raw = load.get('precise')
        raw = raw if isinstance(raw, dict) else {}
        counts = fields(raw, required + ' restockRecipients finalStockReaders received skipped fallbacks')
        result['precise'] = counts
        for key in change_counts:
            check('precise.' + key, change_counts[key] == counts[key] == initial)
        check('precise.restockRecipients', counts['restockRecipients'] == users)
        check('precise.finalStockReaders', counts['finalStockReaders'] == followup)
        events = catalog['events'] or 0
        received, skipped, fallbacks = counts['received'], counts['skipped'], counts['fallbacks']
        check('precise.skipped', (skipped or 0) > 0)
        check('precise.received', skipped is not None and received == events + skipped
              and users <= received < 2**53)
        check('precise.fallbacks', fallbacks is not None and fallbacks <= events)
        # Includes the intentional coalescing window. Only the timed refresh
        # itself is subject to the HTTP latency thresholds.
        counts['updateMs'] = metric('precise.updateMs', raw.get('updateMs'), batches)
        check('precise.stockChecks', (catalog['stockChecks'] or 0) >= initial + followup * n)
    check('catalog.batches', batches >= initial + followup * n)
    check('catalog.events', (catalog['events'] or 0) >= batches and catalog['events'] == catalog['covered'])
    check('catalog.initial', catalog['initial'] == initial)
    check('catalog.followup', catalog['followup'] == followup * n)
    check('catalog.pending', catalog['pending'] == 0)
    check('catalog.tail', None not in (catalog['tailDue'], catalog['tail'])
          and catalog['tailDue'] <= catalog['tail'] <= batches)
    check('catalog.stockChecks', 0 < (catalog['stockChecks'] or 0) <= batches)
    result['refresh'] = metric('refresh', load.get('refresh'), batches, timed=True)
    for key in ('push', 'pushToStart', 'startToRead', 'restockToRead', 'initialRefresh'):
        result[key] = metric('catalog.' + key, load.get(key), initial)
    # Current workers share the coordinator's actual change timestamp. Historical
    # logs may measure from the planned 2 s mark. Both fields round to 0.01 ms.
    read = result['restockToRead']['p99']
    window = round(10000 - change, 2) if (precise or workers is not None) and change is not None else 8000
    check('catalog.initialWindow', read is not None and read <= window)
    result['laterRefresh'] = metric('catalog.laterRefresh', load.get('laterRefresh'), batches - initial)
    stock = metric('catalog.restockToStock', load.get('restockToStock'), initial if precise else None)
    result['restockToStock'] = stock
    check('catalog.stock', (stock['count'] or 0) <= min(initial, catalog['stockChecks'] or 0))
    if precise:
        # Every successful first read verified stock on the same page, using
        # the same completion timestamp. Updates include the refresh itself.
        check('precise.stockLatency', stock == result['restockToRead'])
        for rank in ('p50', 'p95', 'p99'):
            update, refresh = counts['updateMs'][rank], result['refresh'][rank]
            check('precise.updateMs.' + rank, None not in (update, refresh) and update >= refresh)
    starts = fields(load.get('refreshStarts'), 'all initial later')
    peaks = fields(load.get('refreshPeak1s'), 'all initial later')
    result.update(refreshStarts=starts, refreshPeak1s=peaks)
    for key, expected in (('all', batches), ('initial', initial), ('later', batches - initial)):
        check('refreshStarts.' + key, starts[key] == expected)
        check('refreshPeak1s.' + key, 0 < (peaks[key] or 0) <= min(expected, peaks['all'] or 0))

    periods = load.get('minutes')
    periods = periods if isinstance(periods, list) else []
    check('minutes.length', len(periods) == n)
    result['minutes'] = []
    for i, period in enumerate(periods[:n], 1):
        previous = len(issues)
        prefix = f'minutes.{i}.'
        period = period if isinstance(period, dict) else {}
        minute = fields(period, 'minute batches confirmed added notifications followup')
        minute['passed'] = flag(period, 'passed')
        check(prefix + 'passed', minute['passed'] is True)
        for key, expected in (('minute', i), ('confirmed', buyers), ('added', adds),
                              ('notifications', 6 * buyers), ('followup', followup)):
            check(prefix + key, minute[key] == expected)
        minute['base'] = metric(prefix + 'base', period.get('base'), users * 6, timed=True)
        minute['refresh'] = metric(prefix + 'refresh', period.get('refresh'),
                                   minute['batches'] or 0, timed=True)
        # Every initial read completed before second 10 is also due in minute 1.
        if i == 1:
            check(prefix + 'initial', (minute['batches'] or 0) >= initial)
        minute['evidence_passed'] = len(issues) == previous
        result['minutes'].append(minute)
    check('minutes.batches', sum(m['batches'] or 0 for m in result['minutes']) == batches)
    # A nearest-rank percentile of the union lies within the range of the
    # corresponding percentiles of its partitions. Never average percentiles.
    for key, name in (('base', 'overall'), ('refresh', 'refresh')):
        for rank in ('p50', 'p95', 'p99'):
            parts = [m[key][rank] for m in result['minutes']]
            total = result[name][rank]
            check(f'minutes.{key}.{rank}', parts and None not in parts and total is not None
                  and min(parts) <= total <= max(parts))

    audit = rows.get('reconciliation', {})
    receipt = fields(audit, 'invalid_buyers invalid_carts reserve_rows receipt_rows')
    result['reconciliation'] = receipt
    for key, expected in (('invalid_buyers', 0), ('invalid_carts', 0),
                          ('reserve_rows', payments), ('receipt_rows', payments)):
        check('reconciliation.' + key, receipt[key] == expected)
    # capacity.py folds the load verdict into audit.passed. A load failure can
    # still have matching transactions, so retain both independent outcomes.
    receipt['passed'] = flag(audit, 'passed')
    check('driver.audit_passed', receipt['passed'] is True)
    flags = ('receipts_match', 'reconciled') + (('finalCatalog',) if precise else ())
    for key in flags:
        receipt[key] = flag(audit, key)
        check('reconciliation.' + key, receipt[key] is True)
    initial_stock = users * 2 if seconds == 1800 else users
    target = [buyers, payments, payments, initial_stock - payments, adds]
    for key in ('expected', 'actual', 'buyers_payments_reserves_stock_carts'):
        values = audit.get(key)
        receipt[key] = values if (isinstance(values, list) and len(values) == 5
                                  and all(type(v) is int for v in values)) else None
        check('reconciliation.' + key, receipt[key] == target)
    result['passed'] = not issues
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds', type=int, choices=(60, 180, 900, 1800), required=True)
    parser.add_argument('--users', type=int, required=True)
    parser.add_argument('--limit', type=int, default=384)
    parser.add_argument('--workers', type=int, choices=(1, 2, 4),
                        help='with --sockets, require reported workers, sockets and limit to match')
    parser.add_argument('--sockets', type=int, help='total HTTP socket budget over all workers')
    parser.add_argument('--warm-reads', action='store_true',
                        help='require one preparatory profile and page read per customer')
    parser.add_argument('--precise', action='store_true',
                        help='verify precise storefront coverage for the affected page, implies --isolate')
    parser.add_argument('--isolate', action='store_true',
                        help='require separate budgets for base requests and refreshes')
    args = parser.parse_args()
    if not 200 <= args.users <= 10000 or args.users % 20:
        parser.error('users must be a multiple of 20 between 200 and 10000')
    if not 1 <= args.limit <= 65535:
        parser.error('limit must be between 1 and 65535')
    if (args.workers is None) != (args.sockets is None):
        parser.error('--workers and --sockets must be supplied together')
    if args.workers is not None and not (args.workers <= args.sockets <= 65535 and args.workers <= args.limit):
        parser.error('budgets must cover each worker and be at most 65535')
    result = assess(sys.stdin.buffer, args.users, args.seconds, args.limit, args.workers, args.sockets,
                    warm_reads=args.warm_reads, precise=args.precise, isolate=args.isolate)
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))
    return 0 if result['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
