const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json,settle,liveBrowser} = require('./page.cjs');

const path = '/api/admin/operations';
const sample = (overrides={}) => ({
    sampledAt:Date.now(), uptimeSeconds:1000, heapUsedBytes:134217728, heapMaxBytes:536870912,
    poolActive:2, poolMax:12, poolPending:0, activeStreams:23, requests60s:817,
    errors60s:0, slowRequests60s:0, slowSql60s:0, overdueGroups:0, oldestOverdueSeconds:0,
    ...overrides
});

async function admin({hash='operations',identity,read}={}) {
    const calls = [];
    const p = page('/admin.html#'+hash,async (url,options) => {
        calls.push({url,options});
        const response = read?.(url);
        if (response) return response;
        if (url === '/api/me') return identity || json({roleCode:'admin',userId:19,loginName:'admin-test'});
        if (url === '/api/admin/platform') return json({applications:[],shops:[],categories:[]});
        if (url === path) return json(sample());
        return json({},404);
    });
    const clock = liveBrowser(p);
    // 现有测试 DOM 只解析带 id 的元素。补齐页面里的导航链接和弹窗关闭按钮。
    const nav = p.html.match(/<nav class="work-tabs"[^>]*>([\s\S]*?)<\/nav>/)[1];
    const links = [...nav.matchAll(/<a href="(#[^"]+)"[^>]*>(.*?)<\/a>/g)].map(([,hash,label]) => {
        const link = p.document.createElement('a');
        link.hash = hash;
        link.textContent = label.replace(/<[^>]+>/g,'');
        return link;
    });
    const query = p.document.querySelectorAll;
    p.document.querySelectorAll = s => s === '.work-tabs a' ? links : query(s);
    p.context.history.pushState = p.context.history.replaceState;
    p.get('detail').append(p.document.createElement('button'));
    for (const [,src] of p.html.matchAll(/<script src="\/assets\/js\/([^?"]+)/g)) {
        if (src !== 'common/ui.js') p.script(src);
    }
    p.window.dispatchEvent(new Event('pageshow'));
    await settle();
    return {...p,...clock,calls,monitor:p.get('operations'),link:id=>links.find(a=>a.hash==='#'+id),
        reads:()=>calls.filter(c=>c.url === path)};
}

test('运行监控直接进入只取身份和监控，手动刷新不再读取平台业务数据',async () => {
    const p = await admin();
    assert.deepEqual(p.calls.map(c=>c.url),['/api/me',path]);
    assert.equal(p.reads()[0].options.headers['X-Expected-User'],'19');
    assert.equal(p.get('platform').hidden,false);
    assert.match(p.get('desk-title').textContent,/运行监控/);
    assert.equal(p.link('operations').attrs['aria-current'],'page');
    assert.match(p.monitor.textContent,/817/);
    await p.get('refresh').click();
    await settle();
    assert.deepEqual(p.calls.map(c=>c.url),['/api/me',path,path]);
});

test('从入驻审核点击进入，切回业务页清空采样并停止刷新，再返回重读',async () => {
    const p = await admin({hash:'applications'});
    assert.equal(p.reads().length,0);
    assert.ok(p.link('operations'),'导航缺少运行监控');
    p.link('operations').click();
    await settle();
    assert.equal(p.monitor.hidden,false);
    assert.match(p.monitor.textContent,/817/);
    p.link('applications').click();
    await settle();
    assert.equal(p.monitor.hidden,true);
    assert.equal(p.monitor.textContent,'');
    await p.tick(30000);
    assert.equal(p.reads().length,1);
    p.location.hash='#operations';
    p.window.dispatchEvent(new Event('hashchange'));
    await settle();
    assert.equal(p.reads().length,2);
    assert.match(p.monitor.textContent,/817/);
});

test('匿名和顾客直达均不发起采样，也不会绘制后台',async () => {
    for (const identity of [json({},401),json({roleCode:'customer',userId:21,loginName:'buyer-test'})]) {
        const p = await admin({identity});
        await p.tick(12000);
        assert.equal(p.get('platform').hidden,true);
        assert.equal(p.get('login').hidden,false);
        assert.equal(p.reads().length,0);
    }
});

test('监控直达时身份服务短暂失败仅提供安全的重试入口，恢复后再取样',async () => {
    let offline=true;
    const p=await admin({read:url => offline && url==='/api/me' && json({detail:'private error'},503)});
    assert.equal(p.reads().length,0);
    assert.doesNotMatch(p.get('message').textContent,/private error/);
    const retry=p.get('message').querySelector('button');
    assert.ok(retry);
    offline=false;
    await retry.click();
    await settle();
    assert.match(p.monitor.textContent,/817/);
});

test('直达监控时身份核对一直挂起，外层可见提示超时并支持重试',async () => {
    let release;
    const p = await admin({read:url => {
        if (url === '/api/me' && !release) return new Promise(resolve => {release=resolve;});
    }});
    assert.equal(p.get('platform').hidden,true);
    assert.match(p.get('message').textContent,/身份/);
    await p.tick(15000);
    assert.equal(p.reads().length,0);
    assert.equal(p.calls[0].options.signal.aborted,true);
    const retry=p.get('message').querySelector('button');
    assert.ok(retry);
    await retry.click();
    await settle();
    assert.match(p.monitor.textContent,/817/);
    release(json({},401));
    await settle();
    assert.deepEqual(p.redirects,[]);
    assert.equal(p.get('platform').hidden,false);
});

test('其他后台接口先发现身份失效时立即清除监控，旧请求和路由均不能重新展示',async () => {
    let finish,hold=false;
    const p = await admin({read:url => {
        if (url === '/api/admin/conversations/unread') return json({},403);
        if (url === path && hold) return new Promise(resolve => finish=resolve);
    }});
    assert.equal(p.reads().length,1);
    hold=true;
    p.get('refresh').click();
    await settle();
    await p.context.live('messages');
    assert.equal(p.monitor.textContent,'');
    assert.equal(p.get('platform').hidden,true);
    assert.equal(p.reads()[1].options.signal.aborted,true);
    finish(json(sample({requests60s:222})));
    await settle();
    p.window.dispatchEvent(new Event('hashchange'));
    await p.tick(20000);
    assert.equal(p.monitor.textContent,'');
    assert.equal(p.get('platform').hidden,true);
    assert.equal(p.reads().length,2);
});

test('页面往返后换成另一管理员，即使身份接口成功也不能沿用原账号采样',async () => {
    let change=false;
    const p = await admin({read:url => {
        if (change && url === '/api/me') return json({roleCode:'admin',userId:20,loginName:'second-admin'});
    }});
    assert.equal(p.reads().length,1);
    p.window.dispatchEvent(new Event('pagehide'));
    change=true;
    p.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    await settle();
    assert.equal(p.get('platform').hidden,true);
    assert.equal(p.monitor.textContent,'');
    assert.equal(p.reads().length,1);
});

test('过期样本和失败响应不能伪报正常，也不回显异常详情，恢复时清除过期提示',async () => {
    let result=json(sample({sampledAt:Date.now()-90000}));
    const p=await admin({read:url=>url===path && result});
    assert.equal(p.reads().length,1);
    assert.match(p.monitor.textContent,/过期/);
    result=json({detail:'private failure'},500);
    await p.get('refresh').click();
    await settle();
    assert.match(p.monitor.textContent,/过期/);
    assert.doesNotMatch(p.monitor.textContent,/private failure/);
    result=json(sample({requests60s:484}));
    await p.tick(10000);
    assert.match(p.monitor.textContent,/484/);
    assert.doesNotMatch(p.monitor.textContent,/过期/);
});

test('监控请求长时间未返回时撤销请求，标出旧数据并恢复采样',async () => {
    let hold = false;
    const p = await admin({read:url => url === path && hold ? new Promise(()=>{}) : null});
    assert.equal(p.reads().length,1);
    hold=true;
    p.get('refresh').click();
    await p.tick(15000);
    assert.equal(p.reads()[1].options.signal.aborted,true);
    assert.match(p.monitor.textContent,/过期/);
    hold=false;
    await p.tick(10000);
    assert.equal(p.reads().length,3);
    assert.doesNotMatch(p.monitor.textContent,/过期/);
});

test('已显示的样本不被采样时间更早的响应替换',async () => {
    let data = sample();
    const p = await admin({read:url => url===path && json(data)});
    assert.equal(p.reads().length,1);
    data = sample({sampledAt:data.sampledAt-60000, requests60s:355});
    await p.tick(10000);
    assert.match(p.monitor.textContent,/817/);
    assert.doesNotMatch(p.monitor.textContent,/355/);
    assert.match(p.monitor.textContent,/过期/);
});

test('服务器时钟明显超前时不覆盖原采样，时间校正后自动恢复',async () => {
    let data = sample();
    const p = await admin({read:url => url===path && json(data)});
    data = sample({sampledAt:Date.now()+3600000, requests60s:326});
    await p.tick(10000);
    assert.match(p.monitor.textContent,/时间异常/);
    assert.doesNotMatch(p.monitor.textContent,/326/);
    assert.match(p.monitor.textContent,/817/);
    data = sample({requests60s:825});
    await p.tick(10000);
    assert.match(p.monitor.textContent,/825/);
    assert.doesNotMatch(p.monitor.textContent,/过期/);
});

test('旧业务页面迟到的授权失败不能中止已重新核实身份的监控页',async () => {
    let release;
    const p = await admin({hash:'applications',read:url => {
        if (url === '/api/admin/platform') return new Promise(resolve => {release=resolve;});
    }});
    p.location.hash='#operations';
    p.window.dispatchEvent(new Event('hashchange'));
    await settle();
    assert.match(p.monitor.textContent,/817/);
    release(json({},403));
    await settle();
    assert.equal(p.get('platform').hidden,false);
    assert.match(p.monitor.textContent,/817/);
});

for (const status of [401,403]) {
    test('新页面恢复后旧身份请求才返回 '+status+'，不能清掉新采样或跳走',async () => {
        let release;
        const p = await admin({read:url => {
            if (url === '/api/me' && !release) return new Promise(resolve => {release=resolve;});
        }});
        assert.equal(p.reads().length,0);
        if (status === 403) {
            p.window.dispatchEvent(new Event('pagehide'));
            p.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
        } else {
            p.location.hash='#operations?refresh=1';
            p.window.dispatchEvent(new Event('hashchange'));
        }
        await settle();
        assert.match(p.monitor.textContent,/817/);
        release(json({},status));
        await settle();
        assert.deepEqual(p.redirects,[]);
        assert.equal(p.get('platform').hidden,false);
        assert.match(p.monitor.textContent,/817/);
        await p.tick(10000);
        assert.equal(p.reads().length,2);
    });
}
