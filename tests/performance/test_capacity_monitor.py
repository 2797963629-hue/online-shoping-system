"""Offline checks for the optional Linux capacity sampler."""
import json
from io import BytesIO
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
        class Clock:
            at = 0

            def is_set(self):
                return self.at >= 16

            def wait(self, seconds):
                self.at += seconds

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
    def test_refuses_nonisolated_or_default_targets_without_exposing_diagnostics(self):
        for switches in (['--port', '18211'], ['--isolated-test-db', '--port', '8080']):
            proc = subprocess.run([sys.executable, '-B', str(SCRIPT), *switches,
                                   '--client-config', 'private-source', '--output', 'bad.json'],
                                  capture_output=True, text=True)
            self.assertEqual(proc.returncode, 1, proc.stderr)
            self.assertNotIn('private', proc.stderr + proc.stdout)
            self.assertNotIn('Traceback', proc.stderr)

    def test_signal_flushes_only_one_sanitized_json_document(self):
        with TemporaryDirectory() as directory:
            output = Path(directory) / 'report.json'
            cnf = Path(directory) / 'client.cnf'
            cnf.write_text('[client]\nhost=127.0.0.1\nport=13411\nuser=root\npassword=private\n')
            cnf.chmod(0o600)
            count = 0

            def read():
                nonlocal count
                self.assertFalse(output.exists())
                count += 1
                if count == 1:
                    signal.raise_signal(signal.SIGTERM)
                return sample(count)

            args = ['--isolated-test-db', '--port', '18211', '--client-config', str(cnf),
                    '--output', str(output)]
            with patch.object(monitor, 'make_reader', return_value=read):
                code = monitor.main(args)
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(output.read_text())['samples'], 2)
            self.assertNotIn('private', output.read_text())
            self.assertEqual(set(Path(directory).iterdir()), {cnf, output})


if __name__ == '__main__':
    unittest.main()
