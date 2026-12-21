"""Create a self-contained Chinese report for the two 4-core, 8 GiB ECS hosts."""
import argparse
from pathlib import Path
import sys

from render_capacity_report import STYLE, cells, chart, details, fact, fmt, overview, table
from verify_capacity_release import MAX_BYTES, decode
from verify_split_release import verify


EXTRA = """
.chart,.hosts{margin-top:15px}.volume{overflow:auto}.volume svg{min-width:620px}
.legend{display:flex;gap:18px;align-items:center}.legend span:before{content:"";display:inline-block;
    width:10px;height:10px;border-radius:3px;background:#292928;margin-right:5px}
.legend span:last-child:before{background:#ed601c}
.hosts h3{padding:16px 22px 3px}.hosts .sub{padding:0 22px 15px}
.volume g:hover{opacity:.76}.foot{flex-wrap:wrap;margin-top:12px}
"""


def volume(minutes):
    counts = [(m['base']['count'], m['refresh']['count']) for m in minutes]
    top = ((max(a + b for a, b in counts) + 19999) // 20000) * 20000
    step = 920 / len(minutes)
    width = min(65, step * .7)
    svg = []
    for y, number in ((14, top), (64, top // 2), (114, 0)):
        svg.append(f'<line class="axis" x1="70" x2="990" y1="{y}" y2="{y}"/>'
                   f'<text x="61" y="{y + 4}" text-anchor="end">{fmt(number)}</text>')
    for i, (base, refresh) in enumerate(counts):
        x = 70 + (i + .5) * step
        height = 100 * base / top
        extra = 100 * refresh / top
        svg.append(f'<g><title>第 {i+1} 分钟 · 基础 {fmt(base)} 次 · 回查 {fmt(refresh)} 次</title>'
                   f'<rect x="{x-width/2:.2f}" y="{114-height:.2f}" width="{width:.2f}"'
                   f' height="{height:.2f}" fill="#292928"/>'
                   f'<rect x="{x-width/2:.2f}" y="{114-height-extra:.2f}" width="{width:.2f}"'
                   f' height="{extra:.2f}" fill="#ed601c"/></g>'
                   f'<text x="{x:.2f}" y="134" text-anchor="middle">{i+1}</text>')
    return f"""<article class="box chart"><div class="caption"><h3>逐分钟请求量</h3>
<div class="legend sub"><span>基础请求</span><span>额外回查</span></div></div>
<div class="volume" tabindex="0"><svg viewBox="0 0 1000 142" role="img"
 aria-label="逐分钟基础请求与额外回查的堆叠柱状图，横轴为分钟，纵轴为次数，详见下表">
{''.join(svg)}</svg></div></article>"""


def hosts(run):
    rows = []
    for key, name in (('service', '服务机'), ('load', '压测机')):
        g = run[key]
        values = (name, fmt(g['samples']), f"{fmt(g['avgCpuBusyPct'])}%",
                  f"{fmt(g['peakCpuBusyPct'])}%", f"{fmt(g['avgCpuStealPct'])}%",
                  f"{fmt(round(g['minAvailableMiB'], 2))} MiB")
        rows.append('<tr>' + cells(values) + '</tr>')
    comparison = table(('主机', '采样次数', 'CPU 平均忙碌', 'CPU 峰值', '平均被抢占', '最低可用内存'), rows)
    return f"""<article class="box hosts"><h3>两端资源 · 含注册期</h3>
<div class="scroll" tabindex="0">{comparison}</div>
<p class="sub">两端分别每秒采样，覆盖注册、预读、建连和正式负载。CPU 忙碌率包含虚拟机被宿主抢占的时间。
任一端可用内存低于 320 MiB 即停测。</p></article>"""


def checks(run):
    p, monitor = run['evidence'], run['monitor']
    full, audit = monitor['fullStreams'], p['reconciliation']
    buyers, _, _, stock, carts = audit['actual']
    return ''.join((
        fact('服务机 · 满流期', [
            ('满流采样跨度', f"{fmt(full['spanMs'] / 1000)} 秒"),
            ('CPU 平均忙碌', f"{fmt(full['avgCpuBusyPct'])}%"),
            ('连接池等待线程峰值', fmt(full['peakPoolPending'])),
            ('行锁等待次数', fmt(full['rowLockWaits'])),
            ('行锁累计等待', f"{fmt(full['rowLockTimeMs'])} ms")],
            '满流期取首次至末次观测到 10,000 条 SSE 连接的采样区间。采样边界与请求计时略有差异。'),
        fact('库存与通知', [
            ('10 秒内首轮回查', f"{fmt(p['catalog']['initial'])} 人"),
            ('每分钟后续覆盖', f"{fmt(min(m['followup'] for m in p['minutes']))} 人"),
            ('补货准备至首轮回读 P99', f"{fmt(p['restockToRead']['p99'])} ms"),
            ('私有通知', fmt(p['stream']['notifications'])),
            ('SSE 断连', f"{fmt(p['stream']['disconnected'])} 次")],
            '从协调进程广播补货准备信号起计，含补货前等待、推送、错峰和回查。所有顾客须在正式计时开始后的 10 秒内完成首轮回查。'),
        fact('模拟付款与对账', [
            ('购买人数', fmt(buyers)), ('匹配下单回执', f"{fmt(audit['receipt_rows'])} 笔"),
            ('库存预占流水', f"{fmt(audit['reserve_rows'])} 条"),
            ('剩余库存', f'{fmt(stock)} 件'), ('购物车核对', f'{fmt(carts)} 人')],
            '两端分别对同一隔离库执行全库核验，均通过。每分钟同一批买家各模拟付款一次。30 分钟档初始库存加倍。'),
    ))


def keepalive_note(setup):
    fields = ('keepAliveProfiles', 'sellerKeepAliveProfiles')
    if not any(key in setup for key in fields):
        return '保活次数未记录。'
    counts = [setup.get(key) for key in fields]
    if any(type(n) is not int or not 0 <= n < 2**53 for n in counts):
        raise ValueError('invalid session keepalive counts')
    return f'期间发起的会话保活请求中，顾客 {fmt(counts[0])} 次、商家 {fmt(counts[1])} 次。'


def panel(run):
    p = run['evidence']
    minutes, setup = p['minutes'], p['setup']
    n = len(minutes)
    peak = max(m[k]['p99'] for m in minutes for k in ('base', 'refresh'))
    scale = next(s for s in (4, 8, 20, 40, 60, 80, 100, 160, 200, 300, 400, 600, 800, 1000) if s >= peak)
    totals = (('基础请求', p['overall']['count'], '每人每分钟 6 次'),
              ('额外商品回查', p['refresh']['count'], f"单秒峰值 {fmt(p['refreshPeak1s']['all'])} 次"),
              ('模拟付款', p['confirmed'], '每分钟 500 笔'), ('加购操作', p['operations']['add']['count'], '每分钟 2,000 次'))
    cards = ''.join(f'<div><dt>{name}</dt><dd><strong>{fmt(count)}</strong><small>{note}</small></dd></div>'
                    for name, count, note in totals)
    return f"""<section class="panel w{n}" aria-label="{n} 分钟实测结果">
<div class="tabline">{n} 分钟档 · 实测 {fmt(p['elapsed_seconds'])} 秒 · 双端全库核验通过</div>
<div class="box summary"><dl class="totals">{cards}</dl>
<p class="note"><b>计时前准备</b>注册期耗时 {fmt(setup['setup_seconds'])} 秒。{keepalive_note(setup)}
预读个人资料和商品分页各 {fmt(setup['warmProfiles'])} 次，用时 {fmt(setup['warmSeconds'])} 秒。
注册、保活、预读和建连均不计入正式负载。</p></div>
<div class="caption"><h2>逐分钟延迟</h2><p class="sub">每分钟及全场均须满足 P95 ≤ 300 ms、P99 ≤ 1,000 ms</p></div>
<p class="sub">P99 表示 99% 的请求在该时间内完成。基础请求混合统计七类操作，回查从计划发起请求时起计，包含排队时间。</p>
<div class="charts">{chart(p, 'base', scale)}{chart(p, 'refresh', scale)}</div>
{volume(minutes)}
<p class="sub">实测时长含尾部排空。回查按计划发起时间归入各分钟，计划在窗口结束后发起的回查计入最后一分钟。</p>
{details(p)}{hosts(run)}<div class="facts">{checks(run)}</div></section>"""


def render(raw):
    data = decode(raw)
    verify(data)
    runs = sorted(data['runs'], key=lambda r: r['seconds'])
    if any(run[role]['logicalCpus'] != 4 for run in runs for role in ('service', 'load')):
        raise ValueError('deployment mismatch')
    tabs = ''.join(f'<input type="radio" name="window" id="w{n}"{" checked" if n == 30 else ""}>'
                   f'<label for="w{n}">{n} 分钟</label>' for n in (3, 15, 30))
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>购go · 阿里云双机万人验收</title><style>{STYLE}{EXTRA}</style></head>
<body><header><div class="wrap"><nav>
<div class="brand"><b>购<span>go</span></b><small>第十九轮 · 双机性能验收</small></div>
<span>阿里云 ECS · 部署规格 4 核 8 GiB × 2 · 同一私网</span></nav>
<div class="heading"><div><span class="stamp">三档离线核验均通过</span><h1>双机万人持续负载</h1>
<p>10,000 个独立顾客各保持一条 SSE 连接，每秒计划发出 1,000 次基础请求。
服务机运行应用与数据库，压测机发起请求。三场独立计时，结果不代表公网容量或万人同时成交。</p></div>
<div>{overview(runs)}</div></div></div></header>
<main class="wrap">{tabs}{''.join(panel(r) for r in runs)}</main>
<footer class="wrap"><p>第十八轮采用同机回环，本轮采用双机私网。可对照同档验收结果与延迟。硬件、会话保活和动态回查量有差异，无法单独归因于某项优化。</p>
<div class="foot"><span>提交 {data['commit'][:12]} · 离线核验按导出数据复算，机器规格取自部署记录。</span>
<span>2 个施压进程 · 普通 HTTP 连接上限 384 条 · 在途上限 4,096 个</span></div></footer>
</body></html>"""


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('source', type=Path)
    parser.add_argument('target', type=Path)
    args = parser.parse_args()
    try:
        if (args.source.suffix.lower() != '.json' or args.target.suffix.lower() != '.html'
                or args.target.is_symlink() or args.target.exists() and args.target.samefile(args.source)):
            raise ValueError
        with args.source.open('rb') as source:
            page = render(source.read(MAX_BYTES + 1))
        args.target.write_text(page, encoding='utf8')
    except (ValueError, OSError, RecursionError, OverflowError):
        print('双机报告生成失败，请检查输入证据与文件路径。', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
