const test = require('node:test');
const assert = require('node:assert/strict');
const {page,liveBrowser,json,settle} = require('./page.cjs');

function sample(requests60s) {
    return json({
        sampledAt:Date.now(),uptimeSeconds:3600,heapUsedBytes:67108864,heapMaxBytes:268435456,
        poolActive:2,poolMax:10,poolPending:0,activeStreams:12,
        requests60s,errors60s:0,slowRequests60s:0,slowSql60s:0,overdueGroups:0,oldestOverdueSeconds:0
    });
}

function monitor() {
    const calls = [],cache = [],denied = [];
    // 故意允许已取消的请求晚到，验证即使取消与响应交错也不会覆盖新数据。
    const p = page('/admin.html#operations',(url,options) => new Promise(resolve => {
        const queue = url === '/api/admin/cache-metrics' ? cache : calls;
        queue.push({url,options,reply:async response => { resolve(response); await settle(); }});
    }));
    const {tick,visible} = liveBrowser(p);
    p.document.hidden = false;
    p.script('common/desk.js');
    const root = p.get('operations');
    assert.ok(root,'管理员需有运行监控模块');
    root.hidden = false;
    if (p.html.includes('/assets/js/admin/operations.js')) p.script('admin/operations.js');
    assert.equal(p.run('typeof createOperations'),'function','管理员页面需加载监控控制器');
    const poll = p.run('createOperations')(root,{
        headers:() => ({'X-Expected-User':'71'}),deny:status => denied.push(status)
    });
    return {poll,root,calls,cache,denied,tick,visible,window:p.window};
}

test('进入监控立即取样，前台每 10 秒带管理员身份刷新，手动刷新无需等到下一次',async () => {
    const {poll,calls,root,tick} = monitor();
    poll.enter();
    assert.equal(calls.length,1);
    await calls[0].reply(sample(731));
    assert.match(root.textContent,/731/);
    await tick(9999);
    assert.equal(calls.length,1);
    await tick(1);
    assert.equal(calls.length,2);
    await calls[1].reply(sample(824));
    assert.match(root.textContent,/824/);
    await tick(10000);
    assert.equal(calls.length,3);
    await calls[2].reply(sample(926));
    poll.refresh();
    assert.equal(calls.length,4);
    await calls[3].reply(sample(645));
    assert.match(root.textContent,/645/);
    for (const {url,options} of calls) {
        assert.equal(url,'/api/admin/operations');
        assert.equal(options.method ?? 'GET','GET');
        assert.equal(options.cache,'no-store');
        assert.equal(options.headers['X-Expected-User'],'71');
    }
});

test('慢请求期间手动与定时刷新均不重叠，请求结束后仍能继续刷新',async () => {
    const {poll,calls,cache,tick} = monitor();
    poll.enter();
    poll.refresh();
    await tick(10000);
    assert.equal(calls.length,1);
    assert.equal(cache.length,1);
    await calls[0].reply(sample(731));
    await tick(10000);
    assert.equal(calls.length,2);
});

test('后台打开不采样，隐藏取消在途请求，恢复即读且晚到样本不能覆盖新值',async () => {
    const {poll,calls,root,tick,visible} = monitor();
    visible(false);
    poll.enter();
    poll.refresh();
    await tick(20000);
    assert.equal(calls.length,0);
    visible(true);
    assert.equal(calls.length,1);
    await calls[0].reply(sample(645));
    assert.match(root.textContent,/645/);
    poll.refresh();
    const stale = sample(731);
    visible(false);
    assert.doesNotMatch(root.textContent,/645/);
    assert.equal(calls[1].options.signal.aborted,true);
    await tick(20000);
    assert.equal(calls.length,2);
    visible(true);
    assert.equal(calls.length,3);
    await calls[2].reply(sample(824));
    await calls[1].reply(stale);
    assert.match(root.textContent,/824/);
    assert.doesNotMatch(root.textContent,/731/);
    await tick(10000);
    assert.equal(calls.length,4);
});

for (const event of ['leave','pagehide']) {
    test(event + ' 清空已显示样本、取消刷新，后续可见性变化不会重启轮询',async () => {
        const {poll,calls,cache,root,tick,visible,window} = monitor();
        poll.enter();
        await calls[0].reply(sample(731));
        assert.match(root.textContent,/731/);
        poll.refresh();
        if (event === 'leave') poll.leave();
        else window.dispatchEvent(new Event('pagehide'));
        assert.doesNotMatch(root.textContent,/731/);
        assert.equal(calls[1].options.signal.aborted,true);
        assert.equal(cache.length,1);
        assert.equal(cache[0].options.signal.aborted,true);
        await calls[1].reply(sample(824));
        assert.doesNotMatch(root.textContent,/731|824/);
        visible(false);
        visible(true);
        await tick(20000);
        assert.equal(calls.length,2);
        assert.equal(cache.length,1);
    });
}

for (const status of [401,403]) {
    test('监控返回 ' + status + ' 时清空样本、通知权限失效并停止刷新',async () => {
        const {poll,calls,root,tick,denied} = monitor();
        poll.enter();
        await calls[0].reply(sample(731));
        assert.match(root.textContent,/731/);
        await tick(10000);
        await calls[1].reply(json({},status));
        assert.deepEqual(denied,[status]);
        assert.doesNotMatch(root.textContent,/731/);
        await tick(20000);
        assert.equal(calls.length,2);
    });
}

test('重新进入后旧请求迟到的 403 不得中断本轮监控',async () => {
    const {poll,calls,denied,root,tick} = monitor();
    poll.enter();
    poll.leave();
    poll.enter();
    assert.equal(calls.length,2);
    await calls[1].reply(sample(824));
    await calls[0].reply(json({},403));
    assert.deepEqual(denied,[]);
    assert.match(root.textContent,/824/);
    await tick(10000);
    assert.equal(calls.length,3);
});

test('采样故障更新页面状态且不泄露异常详情，后续轮询自动恢复',async () => {
    const {poll,calls,denied,root,tick} = monitor();
    poll.enter();
    await calls[0].reply(sample(731));
    const healthy = root.textContent;
    await tick(10000);
    await calls[1].reply(json({detail:'sensitive server detail'},503));
    assert.deepEqual(denied,[]);
    assert.notEqual(root.textContent,healthy);
    assert.doesNotMatch(root.textContent,/sensitive server detail/);
    await tick(10000);
    assert.equal(calls.length,3);
    await calls[2].reply(sample(824));
    assert.match(root.textContent,/824/);
    assert.doesNotMatch(root.textContent,/731/);
});
