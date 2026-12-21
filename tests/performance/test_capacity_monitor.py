"""Offline checks for the optional Linux capacity sampler."""
from contextlib import redirect_stderr, redirect_stdout
import json
from io import BytesIO, StringIO
import os
from pathlib import Path
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import capacity_monitor as monitor
from operations_probe import FIELDS

SCRIPT = Path(__file__).with_name('capacity_monitor.py')
UID = '01010101-0000-4444-8888-000000000001'
STATUS = (f'13411\t8.4.3\t{UID}\t1\t1\n'
          'Innodb_row_lock_time\t207\nInnodb_row_lock_waits\t15\nSlow_queries\t3\nUptime\t18\n')


def sample(i, streams=10000):
    app = dict.fromkeys(FIELDS, 0)
    app.update(activeStreams=streams, poolMax=10, poolActive=3, poolPending=2 if i == 0 else 1,
               poolAcquisitions=100 + 4 * i, poolAcquireNanos=100000 + 5000 * i,
               poolAcquireMaxNanos=12500, poolTimeouts=3 + i, heapUsedBytes=1000 + i,
               sampledAt=100000 + i * 1000, uptimeSeconds=3 + i, secret='private')
    db = dict(uuid=UID, Uptime=18 + i, Innodb_row_lock_time=207 + i * 11,
              Innodb_row_lock_waits=15 + i * 2, Slow_queries=3, hidden='private')
    return app, db, (1000 + 100 * i, 300 + 65 * i, 600 - i)


class Clock:
    at = 0

    def is_set(self):
        return self.at >= 16

    def wait(self, seconds):
        self.at += seconds


class MonitorData(unittest.TestCase):
    def test_database_requires_consistent_mysql84_identity_and_complete_status(self):
        db = monitor.parse_mysql(STATUS, 13411)
        self.assertEqual(db['Innodb_row_lock_time'], 207)
        for damaged in (STATUS.replace('13411', '3306'), STATUS.replace('8.4.3', '8.0.2'),
                        STATUS.replace(UID, 'private'), STATUS.replace('1\t1\n', '2\t1\n'),
                        STATUS.replace('15\n', '-1\n'), STATUS + 'Uptime\t1\n',
                        STATUS.replace('Uptime\t18\n', '')):
            with self.assertRaises(ValueError):
                monitor.parse_mysql(damaged, 13411)

    def test_linux_counters_exclude_guest_double_count_and_idle_wait(self):
        self.assertEqual(monitor.parse_linux('cpu 100 20 30 700 100 20 10 20 30 20\ncpu0 1 2',
                                            'MemTotal: 999999 kB\nMemAvailable: 524288 kB\n'),
                         (1000, 200, 512))
        with self.assertRaises(ValueError):
            monitor.parse_linux('cpu 0 1 2 3 4 5 6 7', 'MemFree: 524288 kB')
        with self.assertRaises(ValueError):
            monitor.parse_linux('cpu 0 1 2 3 4 5 6 -1', 'MemAvailable: 524288 kB')

    def test_acquisition_latency_is_not_row_lock_time_or_lifetime_max_delta(self):
        agg = monitor.Aggregate()
        agg.observe(0, *sample(0, 9000))
        agg.observe(3000, *sample(3))
        agg.observe(4000, *sample(4))
        result = agg.report()
        self.assertTrue(result['ok'])
        self.assertEqual(result['readyAtMs'], 3000)
        self.assertEqual(result['burstSamples'], 2)
        self.assertEqual(result['peaks']['poolPending'], 2)
        self.assertEqual(result['peaks']['heapUsedBytes'], 1004)
        self.assertEqual(result['peaks']['poolAcquireMaxNanos'], 12500)
        self.assertEqual(result['poolDelta'], dict(poolAcquisitions=16, poolAcquireNanos=20000,
                                                   poolTimeouts=4))
        self.assertEqual(result['mysqlDelta'], dict(Innodb_row_lock_time=44, Innodb_row_lock_waits=8,
                                                    Slow_queries=0))
        self.assertEqual(result['linux']['minAvailableMiB'], 596)
        self.assertEqual(result['linux']['peakCpuBusyPct'], 65)
        self.assertNotIn('private', json.dumps(result))
        self.assertNotIn(UID, json.dumps(result))

    def test_optional_metrics_are_unknown_not_zero(self):
        agg = monitor.Aggregate()
        for i in (0, 4):
            app, db, cpu = sample(i)
            del app['poolAcquisitions']
            app.update(poolAcquireNanos=None, poolAcquireMaxNanos=None, poolTimeouts=None)
            agg.observe(i * 1000, app, db, cpu)
        result = agg.report()
        self.assertTrue(result['ok'])
        self.assertIsNone(result['peaks']['poolAcquireMaxNanos'])
        self.assertTrue(all(v is None for v in result['poolDelta'].values()))

    def test_full_stream_windows_exclude_setup_and_shutdown_and_weight_cpu_by_ticks(self):
        agg = monitor.Aggregate()
        for i, streams, ticks, busy, active, pending in (
                (0, 9000, 1000, 300, 10, 8),
                (3, 10000, 1300, 500, 1, 0),
                (4, 10000, 1400, 590, 6, 2),
                (12, 10000, 2200, 990, 2, 1),
                (13, 10000, 2300, 1060, 9, 5),
                (16, 0, 2600, 1360, 10, 9)):
            app, db, _ = sample(i, streams)
            app.update(poolActive=active, poolPending=pending)
            agg.observe(i * 1000, app, db, (ticks, busy, 600))
        result = agg.report()
        self.assertEqual(result['poolDelta']['poolAcquisitions'], 64)
        self.assertEqual(result['peaks']['poolPending'], 9)
        self.assertEqual(result['fullStreams'], dict(
            samples=4, spanMs=10000, avgCpuBusyPct=56, poolAcquisitions=40,
            avgPoolAcquireNanos=1250, rowLockWaits=20, rowLockTimeMs=110,
            peakPoolActive=9, peakPoolPending=5))
        self.assertEqual(result['burstStreams'], dict(
            samples=3, spanMs=9000, avgCpuBusyPct=54.44, poolAcquisitions=36,
            avgPoolAcquireNanos=1250, rowLockWaits=18, rowLockTimeMs=99,
            peakPoolActive=6, peakPoolPending=2))
        extra = {k: result[k] for k in ('fullStreams', 'burstStreams')}
        self.assertLess(len(json.dumps(extra)), 1100)
        self.assertNotIn(UID, json.dumps(result))
        self.assertNotIn('private', json.dumps(result))

    def test_windows_require_two_full_samples_and_nonzero_denominators(self):
        agg = monitor.Aggregate()
        agg.observe(0, *sample(0, 9000))
        self.assertIsNone(agg.report()['fullStreams']['peakPoolPending'])
        agg.observe(3000, *sample(3))
        single = agg.report()['fullStreams']
        for key in ('spanMs', 'poolAcquisitions', 'avgCpuBusyPct', 'rowLockWaits'):
            self.assertIsNone(single[key])
        app, db, _ = sample(13)
        app.update(poolAcquisitions=112, poolAcquireNanos=115000)
        agg.observe(13000, app, db, sample(3)[2])
        result = agg.report()
        self.assertEqual(result['burstStreams'], single)
        self.assertEqual(result['fullStreams']['poolAcquisitions'], 0)
        self.assertIsNone(result['fullStreams']['avgPoolAcquireNanos'])
        self.assertIsNone(result['fullStreams']['avgCpuBusyPct'])

    def test_unknown_values_only_affect_their_own_window_and_metric(self):
        agg = monitor.Aggregate()
        for i in (0, 3, 4, 13, 16):
            app, db, cpu = sample(i, 0 if i == 0 else 10000)
            if i == 0:
                del app['poolAcquisitions']
            if i == 13:
                app.update(poolAcquireNanos=None, poolPending=None, poolActive=None, poolMax=None)
            agg.observe(i * 1000, app, db, cpu)
        result = agg.report()
        self.assertTrue(result['ok'])
        self.assertIsNone(result['poolDelta']['poolAcquisitions'])
        self.assertEqual(result['fullStreams']['poolAcquisitions'], 52)
        self.assertIsNone(result['fullStreams']['avgPoolAcquireNanos'])
        self.assertIsNone(result['fullStreams']['peakPoolPending'])
        self.assertEqual(result['burstStreams']['avgPoolAcquireNanos'], 1250)
        self.assertEqual(result['burstStreams']['peakPoolPending'], 1)

    def test_restarts_counter_resets_and_invalid_samples_are_not_silent(self):
        for changes, database in ((dict(poolPending=True), {}), (dict(poolAcquisitions=False), {}),
                                  (dict(poolAcquireNanos=1), {}), (dict(uptimeSeconds=1), {}),
                                  (dict(sampledAt=120000), {}),
                                  ({}, dict(uuid='other')), ({}, dict(Innodb_row_lock_time=1))):
            with self.subTest(app=changes, database=database):
                agg = monitor.Aggregate()
                agg.observe(0, *sample(0))
                app, db, cpu = sample(4)
                with self.assertRaises(ValueError):
                    agg.observe(4000, app | changes, db | database, cpu)
                self.assertFalse(agg.report()['ok'])
                self.assertIsNone(agg.report()['mysqlDelta']['Innodb_row_lock_waits'])

    def test_burst_samples_once_then_reverts_to_three_seconds(self):
        clock = Clock()
        seen = []

        def read():
            i = round(clock.at)
            seen.append(i)
            if i == 8:
                raise OSError('private')
            return sample(i, 9000 if i == 0 else 10000)

        with patch.object(monitor, 'monotonic', side_effect=lambda: clock.at):
            result = monitor.watch(read, clock)
        self.assertEqual(seen, [0, *range(3, 14), 16])
        self.assertFalse(result['ok'])
        self.assertEqual(result['failedSamples'], 1)
        self.assertIsNone(result['poolDelta']['poolTimeouts'])
        for key in ('fullStreams', 'burstStreams'):
            self.assertIsNone(result[key]['poolAcquisitions'])
            self.assertIsNone(result[key]['avgCpuBusyPct'])
            self.assertIsNone(result[key]['rowLockWaits'])
        self.assertNotIn('private', json.dumps(result))


class ReadPath(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config = Path(directory.name) / 'local.cnf'
        self.args = SimpleNamespace(port=18211, client_config=self.config)
        self.contents = '[client]\nhost=127.0.0.1\nuser=root\nport=13411\npassword=private\n'
        self.config.write_text(self.contents)
        self.config.chmod(0o600)

    def test_rejects_ambiguous_or_non_loopback_config(self):
        for raw in (self.contents.replace('13411', '3306'), self.contents.replace('13411', '18211'),
                    self.contents.replace('127.0.0.1', '10.0.0.1'), self.contents + '!include another.cnf'):
            self.config.write_text(raw)
            with self.assertRaises(ValueError):
                monitor.make_reader(self.args)

    def test_validates_db_before_login_and_reuses_local_session(self):
        endpoints = []

        def open_local(req, timeout):
            endpoints.append(req if isinstance(req, str) else req.full_url)
            self.assertLessEqual(timeout, 2)
            response = BytesIO(b'{}' if len(endpoints) == 1 else json.dumps(sample(0)[0]).encode())
            response.status = 200
            return response

        reader = monitor.make_reader(self.args)
        with patch.object(monitor.subprocess, 'run') as mysql, \
                patch.object(monitor, 'build_opener', return_value=SimpleNamespace(open=open_local)), \
                patch.object(Path, 'read_text', side_effect=[
                    'cpu 100 20 30 700 100 20 10 20', 'MemAvailable: 524288 kB'] * 2):
            mysql.return_value.stdout = STATUS.replace('13411', '3306')
            with self.assertRaises(ValueError):
                reader()
            self.assertEqual(endpoints, [])
            mysql.return_value.stdout = STATUS
            for _ in range(2):
                app, db, host = reader()
                self.assertEqual((app['activeStreams'], db['Innodb_row_lock_waits'], host[2]),
                                 (10000, 15, 512))
            self.assertEqual(endpoints, ['http://127.0.0.1:18211/api/session',
                                         *['http://127.0.0.1:18211/api/admin/operations'] * 2])
            command = mysql.call_args.args[0]
            self.assertIn('--host=127.0.0.1', command)
            self.assertIn('--port=13411', command)
            self.assertNotIn('private', ' '.join(command))
            self.assertLessEqual(mysql.call_args.kwargs['timeout'], 2)


class MonitorCli(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.output = Path(directory.name) / 'report.json'
        self.cnf = Path(directory.name) / 'client.cnf'
        self.fault = Path(directory.name) / 'sample.fault'
        self.pulse = Path(directory.name) / 'sample.fault.pulse'
        self.base = ['--isolated-test-db', '--port', '18211', '--client-config', str(self.cnf),
                     '--output', str(self.output)]

    def simulate(self, read, *extra):
        clock = Clock()
        with patch.object(monitor, 'Event', return_value=clock), \
                patch.object(monitor, 'monotonic', side_effect=lambda: clock.at), \
                patch.object(monitor, 'make_reader', return_value=lambda: read(round(clock.at))):
            return monitor.main(self.base + list(extra))

    def test_stream_windows_and_cadence_follow_the_selected_population(self):
        for users in (20, 200, 400, 600, 1000, 3000, 5000, 8000, 10000):
            with self.subTest(users=users):
                times = []

                def read(i):
                    times.append(i)
                    return sample(i, users if 3 <= i < 16 else users - 1)

                fault = self.fault.with_name(f'{users}.fault')
                code = self.simulate(read, '--users', str(users), '--fault-file', str(fault))
                self.assertEqual(code, 0)
                self.assertFalse(fault.exists())
                self.assertEqual(times, [0, *range(3, 14), 16])
                report = json.loads(self.output.read_bytes())
                self.assertEqual(report['readyAtMs'], 3000)
                self.assertEqual(report['burstSamples'], 10)
                self.assertEqual(report['burstStreams']['samples'], 10)
                self.assertEqual(report['fullStreams']['samples'], 11)
                self.assertEqual(report['fullStreams']['spanMs'], 10000)
                self.assertEqual(report['burstPeaks']['activeStreams'], users)

    def test_rejects_populations_outside_the_driver_contract(self):
        for invalid in ('0', '-20', '19', '21', '10001', '10020'):
            with self.subTest(users=invalid), redirect_stderr(StringIO()), \
                    self.assertRaises(SystemExit) as stop:
                monitor.main(self.base + ['--users', invalid])
            self.assertEqual(stop.exception.code, 2)

    def test_first_bad_sample_signals_immediately_and_keeps_the_final_audit(self):
        seen = {}

        def read(i):
            seen[i] = self.fault.read_bytes() if self.fault.exists() else None
            if i in (2, 3):
                raise OSError('private')
            return sample(i)

        code = self.simulate(read, '--fault-file', str(self.fault))
        self.assertEqual(code, 1)
        self.assertIsNone(seen[2])
        self.assertEqual(seen[3], b'sample-failed\n')
        self.assertEqual(seen[16], b'sample-failed\n')
        report = json.loads(self.output.read_bytes())
        self.assertEqual(report['failedSamples'], 2)
        self.assertFalse(report['ok'])
        self.assertIsNone(report['poolDelta']['poolTimeouts'])
        self.assertNotIn('private', json.dumps(report))

    def test_only_successful_samples_create_and_refresh_the_pulse(self):
        seen = {}
        old = 946684800

        def read(i):
            seen[i] = self.pulse.stat().st_mtime if self.pulse.exists() else None
            if i in (1, 2) and self.pulse.exists():
                os.utime(self.pulse, (old, old))
            if i == 2:
                raise OSError('private')
            return sample(i)

        self.assertEqual(self.simulate(read, '--fault-file', str(self.fault)), 1)
        self.assertIsNone(seen[0])
        self.assertIsNotNone(seen[1])
        self.assertGreater(seen[2], old)
        self.assertEqual(seen[3], old)
        self.assertGreater(seen[4], old)
        self.assertEqual(self.pulse.read_bytes(), b'')

    def test_subthreshold_memory_trips_even_before_ready_and_retains_minimum(self):
        seen = {}

        def read(i):
            seen[i] = self.fault.exists(), self.pulse.exists()
            app, db, host = sample(i)
            available = {0: 319, 3: 317}.get(i, 320)
            return app, db, (*host[:2], available)

        self.assertEqual(self.simulate(read, '--fault-file', str(self.fault)), 1)
        self.assertEqual(seen[3], (True, False))
        self.assertEqual(self.fault.read_bytes(), b'sample-failed\n')
        report = json.loads(self.output.read_bytes())
        self.assertFalse(report['ok'])
        self.assertEqual(report['failedSamples'], 2)
        self.assertEqual(report['linux']['minAvailableMiB'], 317)

    def test_rejects_stale_or_shared_pulse_before_sampling(self):
        self.pulse.write_bytes(b'old')
        with redirect_stderr(StringIO()):
            self.assertEqual(self.simulate(sample, '--fault-file', str(self.fault)), 1)
            self.assertEqual(self.pulse.read_bytes(), b'old')
            self.pulse.unlink()
            for option in ('--output', '--client-config'):
                self.assertEqual(self.simulate(sample, '--fault-file', str(self.fault),
                                               option, str(self.pulse)), 1)
        self.assertFalse(self.output.exists())
        self.assertFalse(self.pulse.exists())

    def test_first_pulse_creation_cannot_adopt_a_concurrent_file(self):
        def read(i):
            if i == 0:
                self.pulse.write_bytes(b'other')
                os.utime(self.pulse, (946684800, 946684800))
            return sample(i)

        self.assertEqual(self.simulate(read, '--fault-file', str(self.fault)), 1)
        self.assertEqual(self.pulse.read_bytes(), b'other')
        self.assertEqual(self.pulse.stat().st_mtime, 946684800)
        self.assertTrue(self.fault.exists())

    def test_expected_database_uuid_is_checked_from_the_first_sample_without_disclosure(self):
        expected = 'ABCDEF01-0000-4444-8888-000000000002'
        observed = {}

        def read(i):
            observed[i] = self.fault.exists(), self.pulse.exists()
            app, db, host = sample(i)
            if i >= 3:
                db['uuid'] = expected.lower()
            return app, db, host

        with redirect_stderr(StringIO()) as errors, redirect_stdout(StringIO()) as out:
            code = self.simulate(read, '--fault-file', str(self.fault), '--server-uuid', expected)
        self.assertEqual(code, 1)
        self.assertEqual(observed[3], (True, False))
        self.assertEqual(observed[4], (True, True))
        report = json.loads(self.output.read_bytes())
        self.assertFalse(report['ok'])
        self.assertEqual(report['failedSamples'], 1)
        text = errors.getvalue() + out.getvalue() + ''.join(
            path.read_text() for path in (self.output, self.fault, self.pulse))
        for value in (UID, expected):
            self.assertNotIn(value.lower(), text.lower())

    def test_malformed_expected_uuid_is_rejected_without_echoing_input(self):
        with redirect_stderr(StringIO()) as errors, self.assertRaises(SystemExit) as stop:
            self.simulate(sample, '--server-uuid', UID + 'private')
        self.assertEqual(stop.exception.code, 2)
        self.assertNotIn(UID, errors.getvalue())
        self.assertFalse(self.output.exists())

    def test_rejects_existing_or_shared_fault_paths_before_sampling(self):
        self.fault.write_bytes(b'private')
        for conflict in (self.fault, self.output, self.cnf):
            with self.subTest(path=conflict), redirect_stderr(StringIO()) as errors:
                code = self.simulate(sample, '--fault-file', str(conflict))
                self.assertEqual(code, 1)
                self.assertFalse(self.output.exists())
                self.assertEqual(self.fault.read_bytes(), b'private')
                self.assertNotIn(str(conflict), errors.getvalue())

    def test_late_file_collision_cannot_overwrite_or_suppress_the_audit(self):
        def read(i):
            if i == 1:
                self.fault.write_bytes(b'created after startup')
                raise OSError('private')
            return sample(i)

        self.assertEqual(self.simulate(read, '--fault-file', str(self.fault)), 1)
        self.assertEqual(self.fault.read_bytes(), b'created after startup')
        self.assertEqual(json.loads(self.output.read_bytes())['failedSamples'], 1)

    def test_cannot_signal_fault_exits_with_incomplete_report(self):
        directory = self.fault.parent / 'markers'
        directory.mkdir()

        def read(i):
            if i == 2:
                (directory / 'failed.pulse').unlink(missing_ok=True)
                directory.rmdir()
                raise OSError('private')
            return sample(i)

        code = self.simulate(read, '--fault-file', str(directory / 'failed'))
        self.assertEqual(code, 1)
        report = json.loads(self.output.read_bytes())
        self.assertFalse(report['ok'])
        self.assertEqual(report['failedSamples'], 1)
        self.assertEqual(report['durationMs'], 2000)

    def test_refuses_nonisolated_or_default_targets_without_exposing_diagnostics(self):
        for switches in (['--port', '18211'], ['--isolated-test-db', '--port', '8080']):
            proc = subprocess.run([sys.executable, '-B', str(SCRIPT), *switches,
                                   '--client-config', 'private-source', '--output', 'bad.json'],
                                  capture_output=True, text=True)
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertNotIn('private', proc.stderr + proc.stdout)
            self.assertNotIn('Traceback', proc.stderr)

    def test_signal_flushes_only_one_sanitized_json_document(self):
        self.cnf.write_text('[client]\nhost=127.0.0.1\nport=13411\nuser=root\npassword=private\n')
        self.cnf.chmod(0o600)
        count = 0

        def read():
            nonlocal count
            self.assertFalse(self.output.exists())
            count += 1
            if count == 1:
                signal.raise_signal(signal.SIGTERM)
            return sample(count)

        with patch.object(monitor, 'make_reader', return_value=read):
            code = monitor.main(self.base)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(self.output.read_text())['samples'], 2)
        self.assertNotIn('private', self.output.read_text())
        self.assertEqual(set(self.output.parent.iterdir()), {self.cnf, self.output})


if __name__ == '__main__':
    unittest.main()
