"""Render a self-contained Chinese report from a verified capacity release export."""
import argparse
from pathlib import Path
import sys

from verify_capacity_release import MAX_BYTES, REPO, decode, verify


GITHUB = 'https://github.com/' + REPO
OPERATIONS = (('profile', '个人资料'), ('page', '商品列表'), ('detail', '商品详情'),
              ('order', '提交订单'), ('pay', '模拟付款'), ('add', '加购'), ('cart', '购物车回读'))


STYLE = """
*{box-sizing:border-box}
:root{--ink:#1a1918;--muted:#67645f;--line:#e5e3de;--accent:#ff762e;--burnt:#b63c09}
body{margin:0;background:#f6f5f2;color:var(--ink);font:15px/1.6 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
     font-variant-numeric:tabular-nums}
h1,h2,h3,p,dl,dd{margin:0}a{color:inherit;text-underline-offset:4px;text-decoration-color:#888}
a:hover{color:var(--accent)}a:focus-visible,summary:focus-visible,input:focus-visible+label{outline:3px solid var(--accent);outline-offset:4px}
.wrap{width:min(1180px,92%);margin:auto}
header{background:#191918;color:white}
nav,.brand,.heading,.caption,.foot,.tabline{display:flex;align-items:center;justify-content:space-between;gap:16px}
nav{padding:18px 0;border-bottom:1px solid #ffffff26;font-size:13px;color:#dfdeda}
nav a:first-child{margin-right:22px}.brand{gap:10px;justify-content:start;white-space:nowrap}
.brand b{color:white;font-size:22px;letter-spacing:-.8px}.brand b span{color:var(--accent)}
.brand small{font-size:13px;border-left:1px solid #ffffff40;padding-left:14px;margin-left:4px}
.heading{display:grid;grid-template-columns:1fr 1.1fr;gap:6%;padding:34px 0 39px}
.stamp{display:inline-flex;align-items:center;gap:8px;color:#ff995c;font-size:13px;font-weight:600}
.stamp:before{content:"";width:8px;height:8px;border-radius:50%;background:var(--accent)}
h1{font-size:clamp(28px,3.4vw,42px);line-height:1.27;letter-spacing:-1px;margin:9px 0 14px}
header p{font-size:14px;color:#d3d1cd;line-height:1.85}
table{border-collapse:collapse;width:100%;white-space:nowrap;font-size:14px;text-align:right}
th,td{padding:10px 12px;border-bottom:1px solid var(--line)}
th{color:var(--muted);font-size:13px;font-weight:500}
th:first-child,td:first-child{text-align:left;padding-left:0}
th:last-child,td:last-child{padding-right:0}tbody tr:last-child td{border-bottom:0}
header th,header td{border-color:#ffffff26;padding:8px 6px}
header th{color:#bfbeb9}header td{font-size:16px;font-weight:600}
header td:first-child{font-size:14px;color:#ff995c}
main.wrap{padding-top:26px}
input{position:absolute;width:1px;height:1px;opacity:0}
label{display:inline-block;padding:8px 22px;margin:0 5px 0 0;cursor:pointer;color:var(--muted);
      font-weight:600;font-size:15px;border-radius:9px;white-space:nowrap}
label:hover{background:#ebe9e3}input:checked+label{background:var(--ink);color:white}
.panel{display:none}
#w3:checked~.w3,#w15:checked~.w15,#w30:checked~.w30{display:flow-root}
.tabline{float:right;font-size:14px;height:40px;color:var(--muted);margin-top:-40px}
.box{background:white;border:1px solid var(--line);border-radius:15px;overflow:hidden}
.summary{margin:16px 0 28px}
.totals{display:grid;grid-template-columns:repeat(4,1fr);padding:22px 0}
.totals div{padding:0 clamp(14px,2vw,30px);border-right:1px solid var(--line)}
.totals div:last-child{border:none}
.totals dt{font-size:14px;color:#53504b}
.totals strong{display:block;font-size:clamp(24px,2.6vw,35px);letter-spacing:-1px;line-height:1.4;margin:4px 0}
.totals div:first-child strong{color:var(--burnt)}
.totals small,.sub,footer{color:var(--muted);font-size:13px}
.note{background:#fff5e9;border-top:1px solid #f1e6d9;padding:12px 25px;font-size:14px}
.note b{color:#993509;margin-right:12px}
.caption{margin-bottom:13px}
h2{font-size:21px;line-height:1.5}h3{font-size:17px}
.charts,.facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.chart,.fact{padding:20px 24px}
.chart h3 small{float:right;font-weight:400;color:var(--muted);font-size:13px}
.measures{display:flex;gap:6%;margin:15px 0 10px}
.measures div{flex:1}.measures dt{color:var(--muted);font-size:13px}
.measures dd{font-weight:650;font-size:22px}
.measures div:not(:first-child) dt:before{display:inline-block;content:"";width:16px;height:3px;vertical-align:middle;margin-right:6px}
.measures div:nth-child(2) dt:before{background:#292928}
.measures div:last-child dt:before{background:#ed601c}
.chart svg{width:100%;display:block;overflow:visible}
.chart text{fill:#68655e;font-size:12px}.chart circle{cursor:crosshair}
.chart circle:hover{r:6px;stroke:white;stroke-width:1.5px}
.axis{stroke:#e6e3de;stroke-dasharray:3 4}.chart polyline{fill:none;stroke-width:2.3;stroke-linejoin:round}
.chart .sub{border-top:1px solid var(--line);margin-top:11px;padding-top:12px}
details{margin:13px 0}summary{cursor:pointer;font-weight:600;padding:15px 23px;font-size:15px}
summary::marker{color:var(--burnt)}summary small{margin-left:10px;font-size:13px;color:var(--muted);font-weight:400}
.scroll{overflow:auto;padding:0 22px 15px}.scroll table{min-width:600px}
.scroll tbody tr:hover{background:#fff5e9}.scroll td:first-child{font-weight:600}
.facts{grid-template-columns:repeat(3,minmax(0,1fr));margin:26px 0 0}
.fact h3{margin-bottom:10px}
.fact dl div{display:flex;justify-content:space-between;gap:8px;border-bottom:1px solid #efede9;
             padding:8px 0;font-size:14px}
.fact dl div:last-child{border:0}.fact dt{color:var(--muted)}.fact dd{text-align:right;font-weight:600}
.fact p{margin-top:9px}footer{padding:26px 0 38px}
.foot{border-top:1px solid #dcdad4;padding-top:17px}
@media(max-width:980px){
 .heading{grid-template-columns:1fr;gap:19px;padding:27px 0}.facts{grid-template-columns:1fr 1fr}
 .fact:last-child{grid-column:1/-1}.chart,.fact{padding:15px}
 .measures dd{font-size:19px}.totals small{font-size:12px}
}
@media(max-width:740px){
 nav,.caption,.foot{align-items:flex-start;flex-direction:column;gap:6px}
 nav{gap:12px}.heading{padding:22px 0}header td{font-size:13px}header th{font-size:12px}
 header th,header td{padding:7px 3px}header td:first-child{font-size:13px}
 .charts,.facts{grid-template-columns:1fr;gap:12px}.totals{grid-template-columns:1fr 1fr;row-gap:20px}
 .totals div:nth-child(2){border:0}.totals strong{font-size:23px}
 .note,summary{padding:12px 14px}.note b,summary small{display:block;margin:0}
 label{padding:8px 14px}.tabline{float:none;margin:8px 0 0;height:auto;font-size:13px;gap:8px;flex-wrap:wrap}
 .summary{margin:12px 0 22px}.facts{margin-top:19px}.scroll{padding:0 14px 10px}
 .chart text{font-size:16px}.measures{gap:12px}
}
@media print{
 body{background:white}header{print-color-adjust:exact}
 .panel{display:block;break-before:page}label,input{display:none}.tabline{float:none;margin:0}
 .box{break-inside:avoid}.scroll{overflow:visible}.scroll table{font-size:10px;min-width:0}
}
"""


def fmt(value):
    return f'{value:,}'


def table(headers, rows):
    return ('<table><thead><tr>' + ''.join(f'<th scope="col">{name}</th>' for name in headers)
            + '</tr></thead><tbody>' + ''.join(rows) + '</tbody></table>')


def cells(values):
    return ''.join(f'<td>{value}</td>' for value in values)


def overview(jobs):
    rows = []
    for job in jobs:
        data = job['evidence']
        values = (f"{len(data['minutes'])} 分钟", fmt(data['overall']['count']),
                  fmt(data['refresh']['count']), fmt(data['confirmed']))
        rows.append('<tr>' + cells(values) + '</tr>')
    return table(('独立场次', '正式基础请求', '额外回查', '模拟付款'), rows)


def trend(minutes, kind, scale):
    # The two plots within one window share a zero baseline and the same scale.
    def x(i):
        return round(42 + i * 434 / (len(minutes) - 1), 2)

    def y(value):
        return round(153 - 136 * value / scale, 2)

    svg = []
    for tick in range(5):
        value = tick * scale // 4
        svg.append(f'<line class="axis" x1="42" x2="476" y1="{y(value)}" y2="{y(value)}"/>'
                   f'<text x="33" y="{y(value)+4}" text-anchor="end">{value}</text>')
    for m in minutes:
        n = m['minute']
        if n == 1 or n == len(minutes) or n % (10 if len(minutes) == 30 else 5) == 0 or len(minutes) == 3:
            svg.append(f'<text x="{x(n-1)}" y="177" text-anchor="middle">{n}</text>')
    for rank, color in (('p99', '#ed601c'), ('p95', '#292928')):
        data = [m[kind][rank] for m in minutes]
        coords = ' '.join(f'{x(i)},{y(v)}' for i, v in enumerate(data))
        svg.append(f'<polyline stroke="{color}" points="{coords}"/>')
        for i, value in enumerate(data):
            svg.append(f'<circle cx="{x(i)}" cy="{y(value)}" r="3" fill="{color}">'
                       f'<title>第 {i+1} 分钟 · {rank.upper()} {fmt(value)} ms</title></circle>')
    return ''.join(svg)


def chart(proof, kind, scale):
    minutes = proof['minutes']
    name, totals = ('基础请求', proof['overall']) if kind == 'base' else ('商品回查', proof['refresh'])
    measures = ''.join(f'<div><dt>{rank.upper()}</dt><dd>{fmt(totals[rank])}</dd></div>'
                       for rank in ('p50', 'p95', 'p99'))
    worst = max(minutes, key=lambda m: m[kind]['p99'])
    return f"""<article class="box chart">
<h3>{name}<small>全场分位数 · ms</small></h3><dl class="measures">{measures}</dl>
<svg viewBox="0 0 500 186" role="img" aria-label="{name}逐分钟 P95 和 P99 延迟，横轴为分钟，纵轴为毫秒">
{trend(minutes, kind, scale)}</svg>
<p class="sub">第 {worst['minute']} 分钟的 P99 最高，为 {fmt(worst[kind]['p99'])} ms。</p>
</article>"""


def details(proof):
    rows = []
    for minute in proof['minutes']:
        base, refresh = minute['base'], minute['refresh']
        values = (minute['minute'], base['count'], base['p95'], base['p99'], refresh['count'],
                  refresh['p95'], refresh['p99'], minute['followup'], minute['added'],
                  minute['confirmed'], minute['notifications'])
        rows.append(f"""<tr data-minute="{minute['minute']}">{cells(map(fmt, values))}</tr>""")
    by_minute = table(('分钟', '基础请求', '基础 P95', '基础 P99', '回查次数', '回查 P95', '回查 P99',
                       '后续覆盖人数', '加购', '模拟付款', '私有通知'), rows)
    rows = []
    for key, name in OPERATIONS:
        data = proof['operations'][key]
        rows.append('<tr>' + cells([name] + [fmt(data[k]) for k in ('count', 'p50', 'p95', 'p99')]) + '</tr>')
    by_type = table(('操作', '正式请求次数', 'P50', 'P95', 'P99'), rows)
    n = len(proof['minutes'])
    return f"""<details class="box"><summary>逐分钟明细<small>{n} / {n} 分钟通过 · 延迟单位为毫秒</small></summary>
<div class="scroll" tabindex="0">{by_minute}</div></details>
<details class="box"><summary>七类基础操作<small>各操作全场分位数 · 单位为毫秒</small></summary>
<div class="scroll" tabindex="0">{by_type}</div></details>"""


def fact(title, values, note):
    rows = ''.join(f'<div><dt>{key}</dt><dd>{value}</dd></div>' for key, value in values)
    return f'<article class="box fact"><h3>{title}</h3><dl>{rows}</dl><p class="sub">{note}</p></article>'


def checks(job):
    p, monitor = job['evidence'], job['monitor']
    c, stream, audit = p['catalog'], p['stream'], p['reconciliation']
    buyers, _, _, stock, carts = audit['actual']
    coverage = fact('库存与通知', [
        ('10 秒内首轮回查', f"{fmt(c['initial'])} 人"),
        ('每分钟后续覆盖', f"{fmt(min(m['followup'] for m in p['minutes']))} 人"),
        ('SSE 断连', f"{fmt(stream['disconnected'])} 次"),
        ('补货至收到推送 P99', f"{fmt(p['push']['p99'])} ms"),
        ('补货至首轮回读 P99', f"{fmt(p['restockToRead']['p99'])} ms"),
        ('命中补货页回读 P99', f"{fmt(p['restockToStock']['p99'])} ms")],
        f"首轮回读覆盖所有账号。其中 {fmt(p['restockToStock']['count'])} 次读到补货商品所在页并核对库存。")
    transactions = fact('交易与全库核验', [
        ('参与购买', f'{fmt(buyers)} 人'), ('下单回执匹配', f"{fmt(audit['receipt_rows'])} 笔"),
        ('库存预占流水', f"{fmt(audit['reserve_rows'])} 条"), ('交易商品剩余', f'{fmt(stock)} 件'),
        ('购物车核对', f'{fmt(carts)} 人'), ('独立全库核验', '通过')],
        '每分钟由同一批买家各模拟付款一次。30 分钟档的交易商品初始库存加倍。')
    resources = fact('同机资源采样', [
        ('CPU 忙碌率峰值', f"{fmt(monitor['linux']['peakCpuBusyPct'])}%"),
        ('最低可用内存', f"{fmt(monitor['linux']['minAvailableMiB'])} MiB"),
        ('在途请求峰值', fmt(p['peak'])), ('连接池等待线程峰值', fmt(monitor['peaks']['poolPending'])),
        ('连接池超时', f"{fmt(monitor['poolDelta']['poolTimeouts'])} 次"),
        ('行锁累计等待', f"{fmt(monitor['mysqlDelta']['Innodb_row_lock_time'])} ms")],
        f"共采样 {fmt(monitor['samples'])} 次。施压端、应用和数据库共享 Linux 主机。")
    return coverage + transactions + resources


def panel(job):
    p = job['evidence']
    n, setup = len(p['minutes']), p['setup']
    peak = max(m[k]['p99'] for k in ('base', 'refresh') for m in p['minutes'])
    scale = next(4 * step for step in (1, 2, 5, 10, 15, 20, 25, 40, 50, 75, 100, 150, 200, 250)
                 if 4 * step >= peak)
    warm = setup['warmProfiles'] + setup['warmPages']
    return f"""<section class="panel w{n}" aria-label="{n} 分钟实测结果">
<div class="tabline"><span>{n} 分钟档 · 实测 {fmt(p['elapsed_seconds'])} 秒</span>
<a href="{job['html_url']}">查看本档任务 ↗</a></div>
<div class="box summary"><dl class="totals">
<div><dt>正式基础请求</dt><dd><strong>{fmt(p['overall']['count'])}</strong><small>每人每分钟 6 次</small></dd></div>
<div><dt>额外商品回查</dt><dd><strong>{fmt(p['refresh']['count'])}</strong><small>单秒峰值 {fmt(p['refreshPeak1s']['all'])} 次</small></dd></div>
<div><dt>模拟付款</dt><dd><strong>{fmt(p['confirmed'])}</strong><small>每分钟 500 笔</small></dd></div>
<div><dt>加购操作</dt><dd><strong>{fmt(p['operations']['add']['count'])}</strong><small>每分钟 2,000 次</small></dd></div>
</dl><p class="note"><b>计时前准备</b>万人注册耗时 {fmt(setup['setup_seconds'])} 秒。预读个人资料与商品分页各 {fmt(setup['warmProfiles'])} 次，
共 {fmt(warm)} 次，用时 {fmt(setup['warmSeconds'])} 秒。注册、预读与建连均在正式计时前完成。</p></div>
<div class="caption"><h2>逐分钟延迟</h2><p class="sub">全场及每分钟均须满足 P95 ≤ 300 ms、P99 ≤ 1,000 ms</p></div>
<p class="sub">基础请求按七类操作混合统计，各接口分位见下表。回查从计划发起 HTTP 请求起计，含排队时间。推送与错峰等待另计，见补货至首轮回读。</p>
<div class="charts">{chart(p, 'base', scale)}{chart(p, 'refresh', scale)}</div>
{details(p)}<div class="facts">{checks(job)}</div></section>"""


def render(raw):
    # Never serialize the input into markup. Only verified numeric fields, a
    # fixed-repository URL and the hex commit identifier enter the template.
    data = decode(raw)
    verify(data)
    jobs = sorted(data['jobs'], key=lambda j: j['evidence']['seconds'])
    run, commit = data['run'], data['commit']
    tabs = ''.join(f'<input type="radio" name="window" id="w{n}"{" checked" if n == 30 else ""}>'
                   f'<label for="w{n}">{n} 分钟</label>' for n in (3, 15, 30))
    return f"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"><meta http-equiv="x-dns-prefetch-control" content="off">
<title>购go · 万人持续负载验收</title><style>{STYLE}</style></head>
<body><header><div class="wrap"><nav>
<div class="brand"><svg aria-hidden="true" width="30" height="32" viewBox="0 0 30 32">
<path fill="#ff762e" d="M4 8H26L29 28Q29 31 26 31H4Q1 31 1 28Z"/>
<path fill="none" stroke="#ff762e" stroke-width="3" d="M9 10V8a6 6 0 0 1 12 0v2"/>
<path fill="none" stroke="#191918" stroke-width="2.7" stroke-linecap="round" d="M9 17q6 9 12 0"/></svg>
<b>购<span>go</span></b><small>性能验收报告</small></div>
<div><a href="{GITHUB}/actions/runs/{run}">GitHub 运行 #{run} ↗</a>
<a href="{GITHUB}/commit/{commit}">提交 {commit[:8]} ↗</a></div></nav>
<div class="heading"><div><span class="stamp">三档离线核验均通过</span><h1>万人持续负载验收</h1>
<p>10,000 个独立账号各保持一条 SSE 连接，每秒计划发出 1,000 次基础请求。<br>
Linux 同机测试采用模拟付款，结果不代表公网容量或万人同时成交。</p></div>
<div>{overview(jobs)}</div></div></div></header>
<main class="wrap">{tabs}{''.join(panel(job) for job in jobs)}</main>
<footer class="wrap"><div class="foot"><span>依据导出的 GitHub Actions 记录离线核验。三场独立计时，时长不累加。</span>
<span>2 个施压进程 · 普通 HTTP 连接上限 384 条 · 在途请求上限 4,096 个</span></div></footer>
</body></html>"""


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('source', type=Path)
    parser.add_argument('target', type=Path)
    args = parser.parse_args(argv)
    try:
        if (args.source.suffix.lower() != '.json' or args.target.suffix.lower() != '.html'
                or (args.target.exists() and args.source.samefile(args.target))):
            raise ValueError
        with args.source.open('rb') as source:
            page = render(source.read(MAX_BYTES + 1))
        args.target.write_text(page, encoding='utf-8')
    except (ValueError, OSError, RecursionError, OverflowError):
        print('报告生成失败，请检查离线核验结果和输入输出路径。', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
