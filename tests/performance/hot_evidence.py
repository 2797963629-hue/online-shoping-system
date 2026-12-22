"""GG-051 双机万人单品场的交易与发压证据。仅归档白名单中的汇总值。"""
from math import isfinite


PHASES = ('arguments', 'preflight', 'database', 'identity', 'prepare', 'orders',
          'reserved', 'payment', 'complete')
STAGES = ('config', 'listeners', 'instance', 'schema', 'catalog')
ERRORS = ('PreflightError', 'ValueError', 'KeyError', 'TimeoutError', 'TimeoutExpired', 'RuntimeError',
          'AssertionError', 'CalledProcessError', 'ConnectionResetError', 'ConnectionRefusedError', 'OSError')
INTEGERS = ('users', 'stock', 'prepared_buyers', 'keep_alive_profiles', 'sent', 'preconnected',
            'launched', 'peak_in_flight', 'row_lock_waits', 'row_lock_ms')
TIMINGS = ('send_p50_ms', 'send_p95_ms', 'send_p99_ms', 'send_span_ms', 'launch_span_ms',
           'p95_ms', 'p99_ms', 'end_to_end_p95_ms', 'end_to_end_p99_ms')
ORDER_COUNTS = dict(success=1000, sold_out=9000, conflict=0, timeout=0, error=0)
PAYMENT_COUNTS = dict(success=1000, timeout=0, error=0)
CHECKS = ('unique', 'orders_match', 'ledger_match', 'inventory_match', 'passed')


def fields(row, integers=(), numbers=(), flags=()):
    if not isinstance(row, dict):
        return {}
    result = {}
    for key in integers:
        value = row.get(key)
        if type(value) is int and abs(value) < 2**53:
            result[key] = value
    for key in numbers:
        value = row.get(key)
        if type(value) in (int, float) and abs(value) < 2**53 and isfinite(value):
            result[key] = value
    for key in flags:
        if type(row.get(key)) is bool:
            result[key] = row[key]
    return result


def complete(r):
    """只检查本场计数、时序与逐笔核验结果。延迟不套用持续混合负载的门槛。"""
    if not all(key in r for key in (*INTEGERS, *TIMINGS, 'prepare_ms')):
        return False
    if not (r.get('phase') == 'complete' and r.get('private_preflight') is True
            and r['users'] == r['prepared_buyers'] == r['preconnected'] == r['launched'] == r['sent'] == 10000
            and r['stock'] == 1000 and 1 <= r['peak_in_flight'] <= 10000
            and r['row_lock_waits'] >= 0 and r['row_lock_ms'] >= 0
            and 0 < r['prepare_ms'] <= 3600000
            and 0 <= r['keep_alive_profiles'] <= 10000 * (r['prepare_ms'] // 600000)
            and (r['prepare_ms'] <= 600000 or r['keep_alive_profiles'] > 0)
            and 0 <= r['send_p50_ms'] <= r['send_p95_ms'] <= r['send_p99_ms'] <= r['send_span_ms'] <= 110000
            and 0 < r['launch_span_ms'] <= 110000
            and 0 < r['p95_ms'] <= r['p99_ms'] <= r['end_to_end_p99_ms'] <= 110000
            and r['p95_ms'] <= r['end_to_end_p95_ms'] <= r['end_to_end_p99_ms']
            and r.get('counts') == ORDER_COUNTS and r.get('payment_counts') == PAYMENT_COUNTS):
        return False
    expected = dict(orders=1000, reserves=1000, remaining=0, **dict.fromkeys(CHECKS, True))
    return (r.get('reserved') == dict(expected, payments=0, paid_amount=0)
            and r.get('final') == dict(expected, payments=1000, paid_amount=2500))


def assess(row: dict) -> dict:
    if not isinstance(row, dict):
        return dict(passed=False)
    result = fields(row, INTEGERS, ('prepare_ms', *TIMINGS), ('private_preflight',))
    for key, allowed in (('phase', PHASES), ('preflight_stage', STAGES), ('error', ERRORS)):
        if type(row.get(key)) is str and row[key] in allowed:
            result[key] = row[key]
    for key, expected in (('counts', ORDER_COUNTS), ('payment_counts', PAYMENT_COUNTS)):
        if key in row:
            result[key] = fields(row[key], expected)
    for key in ('reserved', 'final'):
        if key in row:
            result[key] = fields(row[key], ('orders', 'reserves', 'remaining', 'payments'),
                                 ('paid_amount',), CHECKS)
    result['passed'] = (row.get('passed') is True and 'error' not in row and 'preflight_stage' not in row
                        and complete(result) and row['counts'] == ORDER_COUNTS
                        and row['payment_counts'] == PAYMENT_COUNTS)
    return result
