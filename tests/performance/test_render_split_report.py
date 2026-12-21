"""Offline reports use synthetic controller exports only."""
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from test_render_capacity_report import Page
from test_verify_split_release import release


SCRIPT = Path(__file__).with_name('render_split_report.py')


class TimingDisclosures(unittest.TestCase):
    def test_registration_keepalives_are_separate_from_the_timed_load(self):
        from render_split_report import render
        data = release()
        data['runs'][1]['evidence']['setup'].update(keepAliveProfiles=1920, sellerKeepAliveProfiles=4)
        data['runs'][2]['evidence']['setup'].update(keepAliveProfiles=0, sellerKeepAliveProfiles=2**53-1)
        text = ''.join(Page(render(json.dumps(data).encode())).parts)
        self.assertEqual(text.count('保活次数未记录'), 1)
        for item in ('顾客 1,920 次', '商家 4 次', '顾客 0 次', '商家 9,007,199,254,740,991 次',
                     '不计入正式负载', '900,000', '1,800,000'):
            self.assertIn(item, text)

    def test_incomplete_or_unsafe_keepalive_counts_are_rejected(self):
        from render_split_report import render
        for key in ('keepAliveProfiles', 'sellerKeepAliveProfiles'):
            for invalid in ('missing', -1, True, 0.0, 2**53, 'private-secret', None):
                with self.subTest(key=key, invalid=invalid):
                    data = release()
                    setup = data['runs'][0]['evidence']['setup']
                    setup.update(keepAliveProfiles=0, sellerKeepAliveProfiles=1)
                    if invalid == 'missing':
                        del setup[key]
                    else:
                        setup[key] = invalid
                    with self.assertRaises(ValueError):
                        render(json.dumps(data).encode())

    def test_report_distinguishes_dispatch_time_drain_and_comparison_limits(self):
        from render_split_report import render
        data = release()
        data['runs'][0]['evidence']['elapsed_seconds'] = 180.015
        text = ''.join(Page(render(json.dumps(data).encode())).parts)
        for item in ('180.015 秒', '尾部排空', '补货准备至首轮回读 P99', '广播补货准备信号',
                     '第十八轮', '同机回环', '硬件', '保活', '回查量'):
            self.assertIn(item, text)


class SplitReport(unittest.TestCase):
    def cli(self, raw, good=True):
        with TemporaryDirectory() as folder:
            source = Path(folder) / 'test.json'
            target = Path(folder) / 'report.html'
            source.write_text(raw, encoding='utf8')
            target.write_text('previous', encoding='utf8')
            result = subprocess.run([sys.executable, '-B', str(SCRIPT), str(source), str(target)],
                                    capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0 if good else 1, result.stderr)
            self.assertNotIn(b'private-secret', result.stderr + result.stdout)
            self.assertNotIn(b'Traceback', result.stderr)
            self.assertEqual(source.read_text(encoding='utf8'), raw)
            html = target.read_text(encoding='utf8')
            if not good:
                self.assertEqual(html, 'previous')
            return html

    def test_three_windows_have_distinct_minutes_and_both_hosts(self):
        data = release()
        last = data['runs'][2]
        last['service'].update(avgCpuBusyPct=37.92, minAvailableMiB=1821.332)
        last['load'].update(avgCpuBusyPct=75.79, minAvailableMiB=2128.68)
        last['monitor']['fullStreams']['avgCpuBusyPct'] = 29.17
        last['evidence']['minutes'][-1]['base']['p99'] = 671.21
        last['evidence']['minutes'][-1]['refresh']['p95'] = 283.61
        data['runs'].reverse()
        page = Page(self.cli(json.dumps(data)))
        text = ''.join(page.parts)
        for label in ('购go', '双机', '4 核 8 GiB × 2', '同一私网', '公网', '模拟付款',
                      '服务机', '压测机', '全库核验', '回执', '注册期', '满流期', '每分钟',
                      '37.92%', '75.79%', '29.17%', '1,821', '2,128', '671.21', '283.61',
                      '16.25', '180,000', '900,000', '1,800,000', '15,000', data['commit'][:8]):
            self.assertIn(label, text)
        self.assertNotIn('同机测试', text)
        tabs = [t for t in page.elements('input') if t.get('type') == 'radio']
        self.assertEqual(len(tabs), 3)
        self.assertEqual(len({t['name'] for t in tabs}), 1)
        self.assertEqual(sum('checked' in t for t in tabs), 1)
        self.assertEqual({t['id'] for t in tabs}, {t['for'] for t in page.elements('label')})
        self.assertEqual([len(a['points'].split()) for a in page.elements('polyline')],
                         [3] * 4 + [15] * 4 + [30] * 4)
        self.assertEqual(len([r for r in page.elements('tr') if 'data-minute' in r]), 48)
        self.assertIn('第 1 分钟 · 基础 60,000 次 · 回查 20,000 次', text)
        self.assertIn('第 30 分钟 · 基础 60,000 次 · 回查 10,000 次', text)

    def test_invalid_or_contradictory_records_preserve_previous_page(self):
        for change in (lambda r: r.update(driver=False),
                       lambda r: r['evidence']['minutes'][-1]['refresh'].update(p99=1001),
                       lambda r: r.update(databaseService=False),
                       lambda r: r['load'].update(sshMonitored=False),
                       lambda r: r['service'].update(logicalCpus=2),
                       lambda r: r['evidence']['reconciliation'].update(receipt_rows=1)):
            with self.subTest(change=change):
                data = release()
                change(data['runs'][-1])
                self.cli(json.dumps(data), good=False)
        self.cli(json.dumps(release()).replace('"driver": true', '"driver": false,"driver": true'),
                 good=False)
        self.cli('{"private-secret":NaN}', good=False)

    def test_output_never_overwrites_source(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / 'input.json'
            raw = json.dumps(release())
            path.write_text(raw, encoding='utf8')
            result = subprocess.run([sys.executable, '-B', str(SCRIPT), str(path), str(path)],
                                    capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(path.read_text(encoding='utf8'), raw)

    def test_no_network_or_arbitrary_markup_from_extras(self):
        import render_split_report as report
        data = release()
        extra = 'private-secret</style><script>alert(1)</script>'
        first = data['runs'][0]
        data['hostname'] = first['note'] = first['service']['address'] = extra
        first['evidence']['minutes'][2]['comment'] = first['monitor']['ip'] = extra
        with patch('socket.socket', side_effect=AssertionError('network')):
            html = report.render(json.dumps(data).encode())
        self.assertNotIn('private-secret', html)
        self.assertNotIn('url(', html)
        self.assertNotIn('@import', html)
        for tag, attrs in Page(html).tags:
            self.assertNotIn(tag, ('script', 'iframe', 'object', 'img', 'link', 'form'))
            self.assertFalse(any(k.startswith('on') or k in ('src', 'href') for k in attrs))
        self.assertIn("default-src 'none'", html)


if __name__ == '__main__':
    unittest.main()
