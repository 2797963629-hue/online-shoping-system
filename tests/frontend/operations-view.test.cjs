const test = require('node:test');
const assert = require('node:assert/strict');
const {page} = require('./page.cjs');

const normal = {
    sampledAt:new Date(2026,11,17,15,43,29).getTime(), uptimeSeconds:41,
    heapUsedBytes:137 * 1024 ** 2, heapMaxBytes:512 * 1024 ** 2,
    poolActive:23, poolMax:76, poolPending:0, activeStreams:584,
    requests60s:873, errors60s:0, slowRequests60s:0, slowSql60s:0,
    overdueGroups:0, oldestOverdueSeconds:0
};

function view() {
    const p = page('/admin.html#operations');
    for (const [,src] of p.html.matchAll(/<script\b[^>]*\bsrc=["']\/assets\/js\/([^?"']+)/g)) {
        if (src === 'common/desk.js' || src === 'admin/operations.js') p.script(src);
    }
    assert.equal(p.run('typeof renderOperations'),'function','管理员页面应加载运行监控视图');
    const render = p.run('renderOperations');
    const root = p.document.createElement('section');
    return {
        draw:changes => render(root,{...normal,...changes}),
        text:() => root.textContent,
        alerts:() => root.querySelectorAll('.ops-alert').map(node => node.textContent)
    };
}

test('运行监控按本地时间显示采样，区分实时资源、60 秒请求数和两种耗时门槛',() => {
    const v = view();
    v.draw();
    const text = v.text();
    assert.match(text,/2026\D+12\D+17\D+15:43:29/);
    assert.match(text,/41\s*秒/);
    assert.match(text,/137(?:\.0+)?\s*(?:MiB|[／/])/);
    assert.match(text,/512(?:\.0+)?\s*MiB/);
    for (const n of [23,76,584,873]) assert.ok(text.includes(String(n)), '缺少指标值 ' + n);
    assert.match(text,/60\s*秒/);
    assert.match(text,/300\s*ms/i);
    assert.match(text,/200\s*ms/i);
    assert.deepEqual(v.alerts(),[]);
});

for (const [name,changes,reason] of [
    ['5xx',{errors60s:1},/5xx/i],
    ['连接等待',{poolPending:1},/连接|等待/],
    ['慢请求',{slowRequests60s:1},/慢请求|请求.*(?:慢|300)/],
    ['慢 SQL',{slowSql60s:1},/SQL/i],
    ['逾期积压',{overdueGroups:1,oldestOverdueSeconds:10},/积压|超时|关单|逾期/]
]) {
    test(name + ' 达到门槛时说明原因，下一次恢复后移除告警',() => {
        const v = view();
        v.draw(changes);
        const alerts = v.alerts();
        assert.equal(alerts.length,1);
        assert.match(alerts[0],reason);
        v.draw();
        assert.deepEqual(v.alerts(),[]);
    });
}

test('短时积压不告警，多种异常并发时逐项提示，重复采样不累加',() => {
    const v = view();
    v.draw({overdueGroups:19,oldestOverdueSeconds:9});
    assert.match(v.text(),/19/);
    assert.match(v.text(),/9\s*秒/);
    assert.deepEqual(v.alerts(),[]);
    const busy = {overdueGroups:19,oldestOverdueSeconds:57,poolPending:63,errors60s:71,
        slowRequests60s:46,slowSql60s:88};
    v.draw(busy);
    assert.match(v.text(),/57\s*秒/);
    for (const n of [63,71,46,88]) assert.ok(v.text().includes(String(n)), '缺少异常计数 ' + n);
    assert.equal(v.alerts().length,5);
    v.draw(busy);
    assert.equal(v.alerts().length,5);
});

test('连接池全为空时注明暂不可用，其他指标仍可查看',() => {
    const v = view();
    v.draw({poolActive:null,poolMax:null,poolPending:null});
    assert.match(v.text(),/暂不可用/);
    assert.match(v.text(),/873/);
    assert.doesNotMatch(v.text(),/null|NaN|undefined/);
    assert.deepEqual(v.alerts(),[]);
    v.draw();
    assert.doesNotMatch(v.text(),/暂不可用/);
});

test('残缺或非法读数不得替换上次的有效快照',() => {
    const v = view();
    v.draw({errors60s:2});
    const previous = v.text();
    for (const bad of [
        {sampledAt:NaN},{heapUsedBytes:Infinity},{requests60s:'873'},{activeStreams:-1},
        {slowSql60s:undefined},{poolActive:null},{poolMax:null},{poolPending:null}
    ]) {
        assert.throws(() => v.draw(bad),'应拒绝非法读数 ' + Object.keys(bad)[0]);
        assert.equal(v.text(),previous);
    }
});

test('仅显示约定的汇总指标，不渲染额外的用户、路径、SQL 和异常详情',() => {
    const v = view();
    v.draw({errors60s:1,slowSql60s:1,userId:982743,path:'/private/example',
        sql:'SELECT diagnostic_example',error:'internal-example'});
    assert.equal(v.alerts().length,2);
    assert.doesNotMatch(v.text(),/982743|private\/example|diagnostic_example|internal-example/);
});
