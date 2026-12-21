"""Offline release tests, including simulated GitHub jobs and annotations."""
import base64
from copy import deepcopy
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
import zlib

import capacity_summary
import strict_evidence
from test_strict_evidence import lines, sample


SCRIPT = Path(__file__).with_name('verify_capacity_release.py')
REPO = '2797963629-hue/online-shoping-system'
SHA = '0123456789abcdef' * 2 + '98765432'
STEPS = ['Set up job', 'Isolate MySQL and configure a private client',
         'Build and start only the throwaway services',
         'Exercise authenticated storefront with real streams', 'Verify the measured minutes',
         'Check isolated resource samples', 'Reconcile the entire disposable database',
         'Remove disposable services', 'Complete job']


def job(seconds):
    rows = sample(10000, seconds)
    setup = next(row for row in rows if 'setup_seconds' in row)
    setup.update(warmProfiles=10000, warmPages=10000, warmSeconds=5.1)
    rows[-4].update(workers=2, sockets=384, limit=4096, peak=4096)
    proof = strict_evidence.assess(lines(rows).splitlines(), 10000, seconds, 4096, 2, 384,
                                   warm_reads=True)
    peaks = dict(poolPending=1, poolActive=10, poolMax=10, heapUsedBytes=4000, heapMaxBytes=8000,
                 activeStreams=10000, requests60s=99999, errors60s=0, slowRequests60s=1, slowSql60s=0,
                 overdueGroups=0, poolAcquireMaxNanos=2600)
    monitor = dict(ok=True, samples=seconds // 3 + 20, failedSamples=0, burstSamples=10,
                   durationMs=(seconds + 35) * 1000, readyAtMs=33000, peaks=peaks, burstPeaks=peaks.copy(),
                   poolDelta=dict(poolAcquisitions=800000, poolAcquireNanos=49999999, poolTimeouts=0),
                   mysqlDelta=dict(Innodb_row_lock_time=42, Innodb_row_lock_waits=3, Slow_queries=0),
                   linux=dict(minAvailableMiB=320, peakCpuBusyPct=78.5))
    return dict(name=f'capacity ({seconds})', id=seconds + 10,
                html_url=f'https://github.com/{REPO}/actions/runs/321/job/{seconds + 10}',
                started_at='2026-12-21T00:01:00Z', completed_at='2026-12-21T00:50:00Z',
                conclusion='success', steps=[dict(name=s, conclusion='success') for s in STEPS],
                evidence=proof, monitor=monitor, summary=[capacity_summary.extract(rows, seconds)])


def release():
    return dict(run=321, commit=SHA, jobs=[job(t) for t in (900, 1800, 180)])


class ReleaseCli(unittest.TestCase):
    def check_cli(self, raw, code):
        with TemporaryDirectory() as root:
            path = Path(root) / 'export.json'
            path.write_text(raw, encoding='utf8')
            proc = subprocess.run([sys.executable, '-B', str(SCRIPT), str(path)], text=True,
                                  capture_output=True, timeout=10)
        self.assertEqual(proc.returncode, code, proc.stderr)
        self.assertNotIn('private', proc.stderr + proc.stdout)
        self.assertNotIn('Traceback', proc.stderr)
        self.assertIs(json.loads(proc.stdout)['ok'], code == 0)
        if code:
            self.assertTrue(json.loads(proc.stdout)['reason'])

    def test_complete_offline_and_corrupt_exports(self):
        raw = json.dumps(release())
        self.check_cli(raw, 0)
        self.check_cli(raw.replace('"run": 321', '"run": 1, "run": 321'), 1)
        self.check_cli('{"private": NaN}', 1)
        data = release()
        data['jobs'][1]['monitor']['linux']['minAvailableMiB'] = 'private'
        self.check_cli(json.dumps(data), 1)


def set_field(document, path, bad):
    keys = path.split('.')
    target = document
    for key in keys[:-1]:
        target = target[int(key)] if isinstance(target, list) else target[key]
    target[keys[-1]] = bad


def public_responses(data):
    jobs = []
    resources = {'actions/runs/321/jobs': dict(total_count=3, jobs=jobs)}
    for local in data['jobs']:
        copy = deepcopy(local)
        evidence, monitor = copy.pop('evidence'), copy.pop('monitor')
        runner = copy.pop('runner', None)
        copy.pop('summary')
        copy.update(run_id=321, head_sha=SHA, status='completed')
        jobs.append(copy)
        blob = base64.b64encode(zlib.compress(json.dumps(evidence).encode())).decode()
        resources[f"check-runs/{copy['id']}/annotations"] = [
            dict(message='gougo-v1-' + blob), dict(message='unrelated'),
            dict(message='gougo-monitor-' + json.dumps(monitor)),
            dict(message=json.dumps(local['summary'][0]))]
        if runner is not None:
            resources[f"check-runs/{copy['id']}/annotations"].append(
                dict(message='gougo-runner-' + json.dumps(runner)))
    return resources


class ReleaseChecks(unittest.TestCase):
    def test_export_only_published_three_window_evidence(self):
        from verify_capacity_release import export_run
        valid = release()
        for job_record in valid['jobs']:
            job_record['runner'] = dict(cores=4, memoryMiB=15800)
        api = public_responses(valid)
        calls = []

        def fetch(path):
            calls.append(path)
            return api[path]

        self.assertEqual(export_run(321, fetch), valid)
        self.assertEqual(len(calls), 4)
        api['check-runs/910/annotations'].pop()
        with self.assertRaises(ValueError):
            export_run(321, fetch)
        api['actions/runs/321/jobs']['jobs'][0]['conclusion'] = 'failure'
        with self.assertRaises(ValueError):
            export_run(321, fetch)
        with self.assertRaises(ValueError):
            export_run(-1, fetch)

    def test_online_proof_cannot_drop_runner_or_substitute_summary(self):
        from verify_capacity_release import verify
        data = release()
        remote = public_responses(data)
        messages = remote['check-runs/910/annotations']
        summary = messages.pop()
        for extra in ([], [summary, summary], [dict(message='{"paid":1}')],
                      [summary, dict(message='gougo-runner-{"cores":4}')]):
            with self.subTest(extra=extra):
                remote['check-runs/910/annotations'] = messages + extra
                with self.assertRaises(ValueError):
                    verify(data, fetch=remote.__getitem__)

    def test_every_job_must_prove_preparation_and_use_the_new_inflight_budget(self):
        from verify_capacity_release import verify
        valid = release()
        verify(valid)
        for i in range(3):
            for key, bad in (('warmProfiles', 9999), ('warmPages', 9999), ('warmSeconds', True),
                             ('warmSeconds', 0)):
                with self.subTest(i=i, key=key):
                    data = deepcopy(valid)
                    data['jobs'][i]['evidence']['setup'][key] = bad
                    with self.assertRaises(ValueError):
                        verify(data)
            data = deepcopy(valid)
            proof = data['jobs'][i]['evidence']
            proof.update(limit=2048, peak=2048)
            proof['driver_config']['limit'] = 2048
            with self.assertRaises(ValueError):
                verify(data)

    def test_one_run_one_commit_all_three_jobs_each_step_succeeded(self):
        from verify_capacity_release import verify
        valid = release()
        for path, value in (
                ('run', True), ('commit', SHA[:-1]), ('jobs', valid['jobs'][:2]),
                ('jobs', valid['jobs'][:2] + [valid['jobs'][0]]),
                ('jobs.0.head_sha', 'f' * 40), ('jobs.0.commit', 'c' * 40), ('jobs.0.id', True),
                ('jobs.0.html_url', 'https://github.com.evil.invalid/'),
                ('jobs.0.completed_at', '2026-12-21T00:03:00Z'),
                ('jobs.0.conclusion', 'cancelled'), ('jobs.0.steps.6.conclusion', 'skipped'),
                ('jobs.0.steps.6.name', 'unrelated audit'), ('jobs.0.summary', []),
                ('jobs.0.summary.0.paid', 7400), ('jobs.0.summary.0.peak', 384),
                ('jobs.0.summary.0.push.count', 9999)):
            with self.subTest(path=path):
                data = deepcopy(valid)
                set_field(data, path, value)
                with self.assertRaises(ValueError):
                    verify(data)

    def test_with_all_success_flags_set_recheck_the_last_minute_and_actual_totals(self):
        from verify_capacity_release import verify
        valid = release()
        for path, value in (
                ('checks.sse', 1), ('issues', ['hidden']), ('limit', 4097), ('peak', 4097),
                ('driver_config.sockets', 192), ('driver_config.workers', True),
                ('stagger', 'legacy'), ('setup.accounts', 9999), ('start.disconnected', False),
                ('stream.disconnected', 1), ('stream.ready', 9999), ('stream.pulse', 9999),
                ('stream.notifications', 89999), ('stream.mismatches', 1), ('change_at_ms', 9000),
                ('driver_passed', 1), ('planned', 1799999), ('errors', False),
                ('failures', {'refresh-dropped': 1}), ('elapsed_seconds', 1799),
                ('operations.order.count', 14999), ('operations.add.count', 59999),
                ('catalog.initial', 9999), ('catalog.followup', 299999), ('catalog.covered', 0),
                ('refreshStarts.initial', 9999), ('initialRefresh.count', 9999),
                ('restockToStock.count', 0), ('startToRead.count', 9999),
                ('refresh.count', 309999), ('overall.p95', 300.01), ('confirmed', 14999),
                ('reconciliation.actual', [500, 15000, 15000, 5001, 2000]),
                ('reconciliation.receipt_rows', 14999), ('reconciliation.invalid_carts', True),
                ('reconciliation.receipts_match', 1), ('reconciliation.reconciled', False),
                ('minutes.29.minute', 29), ('minutes.29.base.count', 59999),
                ('minutes.29.base.p95', 301), ('minutes.29.refresh.p99', 1000.01),
                ('minutes.29.batches', 9999), ('minutes.29.refresh.count', 9999),
                ('minutes.29.confirmed', 499), ('minutes.29.added', 1999),
                ('minutes.29.followup', 9999), ('minutes.29.notifications', 2999),
                ('minutes.29.evidence_passed', False), ('minutes.29.passed', 1)):
            with self.subTest(path=path):
                data = deepcopy(valid)
                set_field(data['jobs'][1]['evidence'], path, value)
                with self.assertRaises(ValueError):
                    verify(data)

    def test_monitor_integrity_and_resource_floors(self):
        from verify_capacity_release import verify
        valid = release()
        for path, value in (
                ('ok', 1), ('failedSamples', False), ('samples', 1), ('durationMs', 10000),
                ('burstSamples', 0), ('readyAtMs', None), ('peaks.activeStreams', 9999),
                ('burstPeaks.activeStreams', 9999), ('peaks.poolPending', None),
                ('poolDelta.poolTimeouts', 1), ('poolDelta.poolAcquireNanos', None),
                ('mysqlDelta.Innodb_row_lock_time', None), ('linux.minAvailableMiB', 319),
                ('linux.peakCpuBusyPct', True)):
            with self.subTest(path=path):
                data = deepcopy(valid)
                set_field(data['jobs'][2]['monitor'], path, value)
                with self.assertRaises(ValueError):
                    verify(data)

    def test_compare_remote_commit_steps_and_unique_annotations_without_network(self):
        from verify_capacity_release import verify
        valid = release()
        resources = public_responses(valid)
        verify(valid, fetch=resources.__getitem__)
        jobs = 'actions/runs/321/jobs'
        annotations = 'check-runs/1810/annotations'
        for path, value in (
                (jobs + '.jobs.0.head_sha', 'f' * 40),
                (jobs + '.jobs.1.steps.6.conclusion', 'skipped'),
                (annotations + '.0.message', 'gougo-v1-invalid'),
                (annotations + '.0.message', resources['check-runs/190/annotations'][0]['message']),
                (annotations + '.2.message', 'gougo-monitor-{}'),
                (annotations, resources[annotations] + resources[annotations][:1]),
                (annotations, [])):
            with self.subTest(path=path):
                altered = deepcopy(resources)
                set_field(altered, path, value)
                with self.assertRaises(ValueError):
                    verify(valid, fetch=altered.__getitem__)

    def test_long_evidence_uses_bounded_numbered_annotations(self):
        from verify_capacity_release import annotation, public_messages
        import random
        obj = {'samples': [random.Random(i).random() for i in range(900)]}
        raw = json.dumps(obj).encode()
        rows = [dict(message=m) for m in public_messages(raw)]
        self.assertGreater(len(rows), 1)
        self.assertTrue(all(len(r['message']) < 4096 for r in rows))
        self.assertEqual(annotation(rows[::-1], 'gougo-v1-'), obj)
        for incomplete in (rows[1:], rows + rows[:1], rows + [dict(message='gougo-v1-other')]):
            with self.assertRaises(ValueError):
                annotation(incomplete, 'gougo-v1-')

    def test_compressed_annotations_must_end_exactly_once_and_have_bounded_output(self):
        from verify_capacity_release import annotation
        compressed = zlib.compress(b'{}')
        for raw in (compressed[:-1], compressed + compressed, zlib.compress(b' ' * 1100000 + b'{}')):
            message = 'gougo-v1-' + base64.b64encode(raw).decode()
            with self.assertRaises(ValueError):
                annotation([dict(message=message)], 'gougo-v1-')

    def test_optional_runner_and_gc_must_match_the_unique_annotation(self):
        from verify_capacity_release import verify
        data = release()
        data['jobs'][0]['runner'] = dict(cpu='sample', cores=4, memoryMiB=8192,
                                         gcPauses=15, gcMaxMs=61.9, gcP99Ms=61.9)
        verify(data)
        remote = public_responses(data)
        verify(data, fetch=remote.__getitem__)
        entries = remote['check-runs/910/annotations']
        advertised = entries.pop()
        with self.assertRaises(ValueError):
            verify(data, fetch=remote.__getitem__)
        entries.extend([advertised, advertised])
        with self.assertRaises(ValueError):
            verify(data, fetch=remote.__getitem__)
        entries.pop()
        data['jobs'][0]['runner']['gcPauses'] = 16
        with self.assertRaises(ValueError):
            verify(data, fetch=remote.__getitem__)

    def test_online_transport_uses_anonymous_fixed_repository_get_and_refuses_redirects(self):
        import verify_capacity_release as gate
        with patch.object(gate, 'build_opener') as opener:
            opener.return_value.open.return_value = BytesIO(b'{"jobs":[]}')
            self.assertEqual(gate.github('actions/runs/321/jobs'), {'jobs': []})
            request = opener.return_value.open.call_args.args[0]
            self.assertEqual(request.full_url,
                             f'https://api.github.com/repos/{REPO}/actions/runs/321/jobs?per_page=100')
            self.assertEqual(request.get_method(), 'GET')
            self.assertIsNone(request.get_header('Authorization'))
            self.assertIsNone(gate.NoRedirect().redirect_request(request, None, 302, '', {}, 'https://invalid'))


if __name__ == '__main__':
    unittest.main()
