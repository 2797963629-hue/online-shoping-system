"""Recheck a three-job capacity export. --online also compares public GitHub records."""
import argparse
import base64
from datetime import datetime
from http.client import HTTPException
import json
import math
from pathlib import Path
import re
import sys
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import zlib


REPO = '2797963629-hue/online-shoping-system'
API = 'https://api.github.com/repos/' + REPO
WINDOWS = {f'capacity ({s})': s for s in (180, 900, 1800)}
STEPS = ('Isolate MySQL and configure a private client',
         'Build and start only the throwaway services',
         'Exercise authenticated storefront with real streams',
         'Verify the measured minutes', 'Check isolated resource samples',
         'Reconcile the entire disposable database', 'Remove disposable services')
CHECKS = ('format', 'fixture', 'sql', 'registration', 'sse', 'catalog', 'driver',
          'operations', 'overall', 'refresh', 'refreshStarts', 'refreshPeak1s', 'minutes',
          'reconciliation')
MAX_BYTES = 1024 * 1024


class Rejected(ValueError):
    """Diagnostics are fixed labels and validated indices, never raw input."""


def require(condition, reason):
    if not condition:
        raise Rejected(reason)


def unique(pairs):
    data = dict(pairs)
    require(len(data) == len(pairs), 'duplicate field')
    return data


def decode(raw):
    require(len(raw) <= MAX_BYTES, 'oversized document')
    data = json.loads(raw, object_pairs_hook=unique)
    json.dumps(data, allow_nan=False)  # Reject NaN, Infinity and overflowed exponents.
    return data


def same(first, second):
    # JSON booleans and integers must remain distinct even in nested lists.
    return json.dumps(first, sort_keys=True, allow_nan=False) == json.dumps(
        second, sort_keys=True, allow_nan=False)


def integer(value, minimum=0):
    require(type(value) is int and value >= minimum, 'counter')
    return value


def number(value):
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0, 'measurement')
    return value


def expect(row, **expected):
    for key, value in expected.items():
        require(same(row[key], value), key)


def metric(row, count, timed=False):
    require(integer(row['count'], 1) == count, 'sample count')
    p50, p95, p99 = (number(row[k]) for k in ('p50', 'p95', 'p99'))
    require(p50 <= p95 <= p99, 'percentile order')
    if timed:
        require(p95 <= 300 and p99 <= 1000, 'latency')


def verify_minutes(proof, n, audience=10000):
    minutes = proof['minutes']
    require(type(minutes) is list and len(minutes) == n, 'minute count')
    batches = 0
    for i, minute in enumerate(minutes, 1):
        try:
            expect(minute, minute=i, confirmed=500, added=2000, notifications=3000,
                   followup=audience, passed=True, evidence_passed=True)
            count = integer(minute['batches'], audience if i == 1 else 1)
            metric(minute['base'], 60000, timed=True)
            metric(minute['refresh'], count, timed=True)
        except Rejected as error:
            raise Rejected(f'minute {i} {error}') from error
        batches += count
    for field, group in (('base', 'overall'), ('refresh', 'refresh')):
        for rank in ('p50', 'p95', 'p99'):
            parts = [minute[field][rank] for minute in minutes]
            require(min(parts) <= proof[group][rank] <= max(parts), 'partition percentile')
    require(batches >= audience * (n + 1), 'initial and follow-up batches')
    return batches


def verify_precise_reads(proof, n, audience, batches):
    require(proof.get('isolated') is True, 'isolated request budgets')
    require('streamError' not in proof['stream'], 'stream error')
    for key in ('keepAliveProfiles', 'sellerKeepAliveProfiles'):
        require(integer(proof['setup'].get(key)) < 2**53, 'setup counter')
    catalog = proof['catalog']
    data = proof.get('precise')
    require(type(data) is dict, 'precise coverage')
    expect(data, initialRequired=audience, followupRequired=audience, restockRecipients=10000,
           finalStockReaders=audience)
    # The first broadcast alone reached all 10,000 subscribers. Coalescing
    # changes the read count, never the number of broadcasts received.
    received = integer(data['received'], 10000)
    require(received == catalog['events'] + integer(data['skipped'], 1) < 2**53, 'catalog received')
    require(integer(data['fallbacks']) <= catalog['events'], 'catalog fallbacks')
    require(catalog['stockChecks'] >= audience * (n + 1), 'stock coverage')
    require(proof['restockToStock'] == proof['restockToRead'], 'first stock latency')
    require(proof['reconciliation'].get('finalCatalog') is True, 'final catalog')
    # Includes client coalescing before HTTP begins. Keep the HTTP thresholds
    # on refresh itself, and check the same percentile ranks for both series.
    updates = data['updateMs']
    metric(updates, batches)
    for rank in ('p50', 'p95', 'p99'):
        require(updates[rank] >= proof['refresh'][rank], 'notification latency')


def verify_evidence(proof, seconds, *, precise=False):
    """Reject incomplete remote documents without exposing untrusted fields."""
    try:
        return _verify_evidence(proof, seconds, precise)
    except (AttributeError, KeyError, TypeError, OverflowError):
        raise Rejected('malformed evidence') from None


def _verify_evidence(proof, seconds, precise):
    n = seconds // 60
    paid = 500 * n
    # The two changes concern page 34 of the fixed 42-page fixture. Customer
    # zero watches that page in addition to indices 33, 75, ... below 10,000.
    audience = 239 if precise else 10000
    expect(proof, users=10000, seconds=seconds, limit=4096, stagger='candidate', accounts=10000,
           planned=60000 * n, confirmed=paid, errors=0, failures={}, passed=True, driver_passed=True,
           database_verification='external_required', issues=[],
           driver_config=dict(workers=2, sockets=384, limit=4096))
    checks = {*CHECKS, 'precise'} if precise else set(CHECKS)
    require(set(proof['checks']) == checks and
            all(v is True for v in proof['checks'].values()), 'checks')
    require(0 < integer(proof['peak']) <= 4096 and number(proof['elapsed_seconds']) >= seconds,
            'load bounds')
    expect(proof['fixture'], visible=1000, inserted=1003, cleaned=1003)
    integer(proof['fixture']['image_storage_bytes'], 1)
    integer(proof['sql']['db_queries'])
    integer(proof['sql']['rows_examined'])
    number(proof['sql']['db_ms'])
    expect(proof['setup'], accounts=10000, warmProfiles=10000, warmPages=10000)
    require(number(proof['setup']['setup_seconds']) > 0, 'registration')
    require(number(proof['setup']['warmSeconds']) > 0, 'preparatory reads')
    for stage in ('start', 'stream'):
        expect(proof[stage], ready=10000, disconnected=0)
        integer(proof[stage]['minFree'], 320)
    expect(proof['stream'], pulse=10000, mismatches=0, notifications=3000 * n)
    expect(proof, minFree=proof['stream']['minFree'])

    # Per-minute counts for 500 groups, including the 125 final-slot groups.
    counts = dict(profile=19375, page=17875, detail=17750, order=500, pay=500, add=2000, cart=2000)
    require(proof['operations'].keys() == counts.keys(), 'operation set')
    for key, amount in counts.items():
        metric(proof['operations'][key], amount * n)
    metric(proof['overall'], 60000 * n, timed=True)
    batches = verify_minutes(proof, n, audience)
    metric(proof['refresh'], batches, timed=True)
    catalog = proof['catalog']
    integer(catalog['events'], batches)
    expect(catalog, initial=audience, followup=audience * n, pending=0, batches=batches,
           covered=catalog['events'])
    require(integer(catalog['tailDue']) <= integer(catalog['tail']) <= batches, 'tail')
    require(integer(catalog['stockChecks'], 1) <= batches, 'verified stock pages')
    for key in ('push', 'pushToStart', 'startToRead', 'restockToRead', 'initialRefresh'):
        metric(proof[key], audience)
    change = number(proof['change_at_ms'])
    require(0 < change < 10000 and proof['restockToRead']['p99'] <= round(10000 - change, 2),
            'first read window')
    stock = proof['restockToStock']
    metric(stock, integer(stock['count'], 1))
    require(stock['count'] <= min(audience, catalog['stockChecks']), 'stock subset')
    metric(proof['laterRefresh'], batches - audience)
    expect(proof['refreshStarts'], all=batches, initial=audience, later=batches - audience)
    for phase in ('all', 'initial', 'later'):
        require(integer(proof['refreshPeak1s'][phase], 1) <=
                min(proof['refreshStarts'][phase], proof['refreshPeak1s']['all']), 'refresh peak')

    # The half-hour run starts with double stock. Buyer/cart populations stay fixed.
    actual = [500, paid, paid, (20000 if seconds == 1800 else 10000) - paid, 2000]
    expect(proof['reconciliation'], expected=actual, actual=actual,
           buyers_payments_reserves_stock_carts=actual, invalid_buyers=0, invalid_carts=0,
           receipt_rows=paid, reserve_rows=paid, receipts_match=True, reconciled=True, passed=True)
    if precise:
        verify_precise_reads(proof, n, audience, batches)
    summary = dict(seconds=seconds, ready=10000, paid=paid, minFree=proof['minFree'],
                   peak=proof['refreshPeak1s']['all'])
    for key in ('overall', 'refresh', 'push', 'restockToRead'):
        summary[key] = {k: proof[key][k] for k in ('count', 'p95', 'p99')}
    return summary


def verify_monitor(data, seconds, users=10000):
    expect(data, ok=True, failedSamples=0)
    require(integer(data['burstSamples'], 1) <= integer(data['samples'], 2), 'burst size')
    require(integer(data['readyAtMs']) < integer(data['durationMs'], seconds * 1000), 'time span')
    peak, burst = data['peaks'], data['burstPeaks']
    for key in ('poolPending', 'poolActive', 'poolMax', 'heapUsedBytes', 'heapMaxBytes',
                'activeStreams', 'requests60s', 'errors60s', 'slowRequests60s', 'slowSql60s',
                'overdueGroups', 'poolAcquireMaxNanos'):
        require(integer(burst[key]) <= integer(peak[key]), 'resource peak')
    for record in (peak, burst):
        expect(record, activeStreams=users)
    expect(data['poolDelta'], poolTimeouts=0)
    integer(data['poolDelta']['poolAcquisitions'], 1)
    integer(data['poolDelta']['poolAcquireNanos'])
    for key in ('Innodb_row_lock_time', 'Innodb_row_lock_waits', 'Slow_queries'):
        integer(data['mysqlDelta'][key])
    integer(data['linux']['minAvailableMiB'], 320)
    require(number(data['linux']['peakCpuBusyPct']) <= 100, 'cpu')


def timestamp(value):
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(parsed.tzinfo is not None, 'timezone')
    return parsed


def steps(job):
    return [dict(name=step['name'], conclusion=step['conclusion']) for step in job['steps']]


def verify_job(job, run, commit):
    seconds = WINDOWS[job['name']]
    job_id = integer(job['id'], 1)
    expect(job, conclusion='success',
           html_url=f'https://github.com/{REPO}/actions/runs/{run}/job/{job_id}')
    require(job.get('head_sha', commit) == job.get('commit', commit) == commit
            and same(job.get('run_id', run), run), 'provenance')
    span = timestamp(job['completed_at']) - timestamp(job['started_at'])
    require(span.total_seconds() >= seconds, 'job duration')
    names = []
    for step in steps(job):
        require(step['conclusion'] == 'success' and type(step['name']) is str, 'step failed')
        if step['name'] in STEPS:
            names.append(step['name'])
    require(tuple(names) == STEPS, 'missing, reordered or duplicated step')
    summary = verify_evidence(job['evidence'], seconds)
    require(same(job['summary'], [summary]), 'summary mismatch')
    verify_monitor(job['monitor'], seconds)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def github(path):
    # No supplied URL, redirects, proxy credentials or token lookup.
    request = Request(f'{API}/{path}?per_page=100', headers={'Accept': 'application/vnd.github+json'})
    with build_opener(ProxyHandler({}), NoRedirect()).open(request, timeout=15) as response:
        return decode(response.read(MAX_BYTES + 1))


def public_messages(raw):
    # GitHub truncated a half-hour result to 4096 characters. Keep a margin.
    encoded = base64.b64encode(zlib.compress(raw, 9)).decode()
    pieces = [encoded[i:i + 3200] for i in range(0, len(encoded), 3200)]
    require(len(pieces) <= 24, 'too many parts')
    for number, part in enumerate(pieces, 1):
        yield f'gougo-v1-{number}.{len(pieces)}.{part}'


def annotation(rows, prefix):
    matches = [r['message'][len(prefix):] for r in rows if r['message'].startswith(prefix)]
    if prefix == 'gougo-v1-' and any('.' in m for m in matches):
        pieces = {}
        require(1 <= len(matches) <= 24, 'part count')
        for message in matches:
            part = re.fullmatch(r'([1-9][0-9]?)\.([1-9][0-9]?)\.([A-Za-z0-9+/=]{1,3200})', message)
            require(part is not None and int(part[2]) == len(matches), 'invalid part')
            index = int(part[1])
            require(index <= len(matches) and index not in pieces, 'duplicate or missing part')
            pieces[index] = part[3]
        matches = [''.join(pieces[key] for key in sorted(pieces))]
    require(len(matches) == 1, 'missing or duplicate annotation')
    raw = matches[0]
    if prefix == 'gougo-v1-':
        inflater = zlib.decompressobj()
        raw = inflater.decompress(base64.b64decode(raw, validate=True), MAX_BYTES + 1)
        require(inflater.eof and not inflater.unused_data, 'incomplete or oversized zlib stream')
    return decode(raw)


def published_summary(rows):
    return [decode(row['message']) for row in rows if row['message'].startswith('{')]


def verify_remote(data, fetch):
    run = data['run']
    response = fetch(f'actions/runs/{run}/jobs')
    expect(response, total_count=3)
    remote = {integer(job['id'], 1): job for job in response['jobs']}
    require(len(response['jobs']) == len(remote) == 3, 'remote jobs')
    for job in data['jobs']:
        job_id = job['id']
        official = remote[job_id]
        expect(official, run_id=run, head_sha=data['commit'], status='completed')
        for key in ('name', 'html_url', 'started_at', 'completed_at', 'conclusion'):
            require(official[key] == job[key], 'remote job mismatch')
        require(steps(official) == steps(job), 'remote steps')
        rows = fetch(f'check-runs/{job_id}/annotations')
        require(type(rows) is list and len(rows) < 100, 'annotation page')
        require(same(job['summary'], published_summary(rows)), 'remote summary mismatch')
        for key, prefix in (('evidence', 'gougo-v1-'), ('monitor', 'gougo-monitor-')):
            require(same(job[key], annotation(rows, prefix)), 'remote annotation mismatch')
        if 'runner' in job or any(r['message'].startswith('gougo-runner-') for r in rows):
            require('runner' in job, 'missing runner')
            require(same(job['runner'], annotation(rows, 'gougo-runner-')), 'remote runner mismatch')


def verify(data, fetch=None):
    try:
        run = integer(data['run'], 1)
        commit = data['commit']
        require(re.fullmatch('[0-9a-f]{40}', commit), 'commit')
        jobs = data['jobs']
        require(type(jobs) is list and len(jobs) == 3 and
                {job['name'] for job in jobs} == WINDOWS.keys() and
                len({job['id'] for job in jobs}) == 3, 'three distinct windows')
        for job in jobs:
            try:
                verify_job(job, run, commit)
            except Rejected as error:
                raise Rejected(f"{job['name']} {error}") from error
        if fetch is not None:
            verify_remote(data, fetch)
    except (AttributeError, TypeError, KeyError, OverflowError, zlib.error) as error:
        raise ValueError('invalid release') from error


def export_run(run, fetch=github):
    """Fetch all the evidence for one run. Reuse the public checks before writing."""
    run = integer(run, 1)
    endpoint = f'actions/runs/{run}/jobs'
    source = fetch(endpoint)
    expect(source, total_count=3)
    require(len(source['jobs']) == 3, 'incomplete run')
    cache = {endpoint: source}
    data = dict(run=run, commit=source['jobs'][0]['head_sha'], jobs=[])
    for official in source['jobs']:
        expect(official, status='completed', conclusion='success', head_sha=data['commit'])
        job = {k: official[k] for k in ('name', 'id', 'html_url', 'started_at', 'completed_at', 'conclusion')}
        job['steps'] = steps(official)
        path = f"check-runs/{integer(job['id'], 1)}/annotations"
        rows = cache[path] = fetch(path)
        for key, prefix in (('evidence', 'gougo-v1-'), ('monitor', 'gougo-monitor-'),
                            ('runner', 'gougo-runner-')):
            job[key] = annotation(rows, prefix)
        job['summary'] = published_summary(rows)
        data['jobs'].append(job)
    verify(data, fetch=cache.__getitem__)
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('path', type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--online', action='store_true')
    mode.add_argument('--export-run', type=int, help='write a verified public run to a new JSON file')
    args = parser.parse_args()
    online = args.online or args.export_run is not None
    try:
        if args.export_run is not None:
            require(args.path.suffix.lower() == '.json', 'expected .json file')
            data = export_run(args.export_run)
            output = json.dumps(data, ensure_ascii=False, allow_nan=False, indent=2) + '\n'
            require(len(output.encode('utf8')) <= MAX_BYTES, 'oversized export')
            with args.path.open('x', encoding='utf8', newline='\n') as target:
                target.write(output)
        else:
            with args.path.open('rb') as source:
                data = decode(source.read(MAX_BYTES + 1))
            verify(data, fetch=github if online else None)
    except (ValueError, OSError, HTTPException, RecursionError, OverflowError,
            KeyError, IndexError, TypeError, AttributeError, zlib.error) as error:
        reason = str(error) if isinstance(error, Rejected) else 'invalid or inaccessible evidence'
        print(json.dumps(dict(ok=False, online=online, reason=reason)))
        return 1
    print(json.dumps(dict(ok=True, online=online, run=data['run'], commit=data['commit'],
                          seconds=sorted(WINDOWS.values()))))
    return 0


if __name__ == '__main__':
    sys.exit(main())
