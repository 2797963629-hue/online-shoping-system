"""Exercise the offline capacity report with the verifier's three-job fixture."""
from html.parser import HTMLParser
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from test_verify_capacity_release import REPO, SHA, release


SCRIPT = Path(__file__).with_name('render_capacity_report.py')


class Page(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.tags, self.parts = [], []
        self.feed(html)
        self.close()

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))

    def handle_data(self, data):
        self.parts.append(data)

    def elements(self, name):
        return [attrs for tag, attrs in self.tags if tag == name]


class ReportTests(unittest.TestCase):
    def cli(self, raw, *, valid=True):
        with TemporaryDirectory() as root:
            source = Path(root) / 'input.json'
            target = Path(root) / 'report.html'
            source.write_text(raw, encoding='utf-8')
            if not valid:
                target.write_text('preserve', encoding='utf-8')
            result = subprocess.run([sys.executable, '-B', str(SCRIPT), str(source), str(target)],
                                    capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0 if valid else 1, result.stderr)
            self.assertNotIn(b'private', result.stderr + result.stdout)
            self.assertNotIn(b'Traceback', result.stderr + result.stdout)
            self.assertEqual(source.read_text(encoding='utf-8'), raw)
            html = target.read_text(encoding='utf-8')
            if not valid:
                self.assertEqual(html, 'preserve')
            return html

    def test_three_windows_use_real_minute_values_and_separate_preparation(self):
        data = release()
        last = data['jobs'][1]['evidence']['minutes'][-1]
        last['base']['p95'] = 245.37
        last['refresh']['p99'] = 942.18
        page = Page(self.cli(json.dumps(data)))
        text = ''.join(page.parts)
        for label in ('购go', 'Linux', '同机', '公网', '万人同时成交', '模拟付款', '全库核验',
                      '下单回执匹配', '等待线程峰值', '混合统计', '计划发起', '注册耗时',
                      '预读', '20,000', '180,000', '900,000', '1,800,000', '15,000', '245.37', '942.18'):
            self.assertIn(label, text)
        tabs = [a for a in page.elements('input') if a.get('type') == 'radio']
        self.assertEqual(len(tabs), 3)
        self.assertEqual(len({a['name'] for a in tabs}), 1)
        self.assertEqual(sum('checked' in a for a in tabs), 1)
        self.assertEqual({a['id'] for a in tabs}, {a['for'] for a in page.elements('label')})
        self.assertEqual([len(a['points'].split()) for a in page.elements('polyline')],
                         [3] * 4 + [15] * 4 + [30] * 4)
        self.assertGreaterEqual(len(page.elements('details')), 3)
        self.assertEqual(len([a for a in page.elements('tr') if 'data-minute' in a]), 48)
        base = f'https://github.com/{REPO}'
        run = base + '/actions/runs/321'
        self.assertEqual({a['href'] for a in page.elements('a')},
                         {base + '/commit/' + SHA, run, *(f'{run}/job/{i}' for i in (190, 910, 1810))})

    def test_ignores_extra_fields_and_makes_no_network_calls(self):
        import render_capacity_report as report
        data = release()
        extra = 'private</style><script>alert(1)</script>'
        data['jobs'][0].update(runner={'cpu': extra}, token=extra)
        data['jobs'][1]['evidence']['minutes'][0]['debug'] = extra
        with patch('socket.socket', side_effect=AssertionError('network')):
            html = report.render(json.dumps(data).encode())
        self.assertNotIn('private', html)
        self.assertNotIn('url(', html)
        self.assertNotIn('@import', html)
        for tag, attrs in Page(html).tags:
            self.assertNotIn(tag, ('script', 'iframe', 'object', 'img', 'link', 'form'))
            self.assertFalse(any(k.startswith('on') or k == 'src' for k in attrs))
        self.assertIn("default-src 'none'", html)

    def test_invalid_evidence_never_replaces_an_existing_report(self):
        for mutate in (lambda d: d['jobs'].pop(),
                       lambda d: d['jobs'][2]['steps'][6].update(conclusion='skipped'),
                       lambda d: d['jobs'][0].update(html_url='https://private.invalid/'),
                       lambda d: d['jobs'][1]['evidence']['minutes'][-1]['refresh'].update(p99=1001),
                       lambda d: d['jobs'][0]['evidence']['setup'].update(warmPages=9999)):
            data = release()
            mutate(data)
            self.cli(json.dumps(data), valid=False)
        self.cli(json.dumps(release()).replace('"run": 321', '"run": 321, "run": 321'), valid=False)
        self.cli('{"private":NaN}', valid=False)


if __name__ == '__main__':
    unittest.main()
