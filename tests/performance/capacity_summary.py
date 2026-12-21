"""Allowlisted measurements for a completed, reconciled 10k storefront run."""
import json
import math
import sys


def extract(rows, seconds):
    def number(value):
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ValueError
        return value

    start, end = (r for r in rows if 'ready' in r)
    load, = (r for r in rows if 'overall' in r)
    audit, = (r for r in rows if r.get('phase') == 'reconciliation')
    if (seconds not in (180, 900, 1800) or start['ready'] != 10000 or start['disconnected']
            or end['ready'] != 10000 or end['disconnected'] or end['mismatches']
            or load['errors'] or load['passed'] is not True or load['planned'] != seconds * 1000
            or load['push']['count'] != 10000 or load['restockToRead']['count'] != 10000
            or load['overall']['count'] != load['planned'] or load['confirmed'] != seconds // 60 * 500
            or len(load['minutes']) != seconds // 60 or not all(m['passed'] is True for m in load['minutes'])
            or audit['receipt_rows'] != load['confirmed'] or audit['receipts_match'] is not True
            or audit['reconciled'] is not True or audit['passed'] is not True):
        raise ValueError
    result = dict(seconds=seconds, ready=start['ready'], paid=load['confirmed'],
                  minFree=number(end['minFree']), peak=number(load['refreshPeak1s']['all']))
    for field in ('overall', 'refresh', 'push', 'restockToRead'):
        result[field] = {key: number(load[field][key]) for key in ('count', 'p95', 'p99')}
    return result


if __name__ == '__main__':
    try:
        print(json.dumps(extract([json.loads(line) for line in sys.stdin], int(sys.argv[1]))))
    except (TypeError, KeyError, ValueError, IndexError, OverflowError):
        sys.exit('No complete verified measurement')
