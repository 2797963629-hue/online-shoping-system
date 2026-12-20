const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json,settle,liveBrowser} = require('./page.cjs');

const path = '/api/admin/operations';
const cachePath = '/api/admin/cache-metrics';
const cacheSample = (overrides={}) => ({
    mode:'tiered',pageLimit:128,detailLimit:512,l1Hits:2201,l1Misses:422,
    l1Evictions:51,l1Coalesced:32,l1Entries:276,l2Hits:290,l2Misses:98,l2Errors:2,
    dbLoads:100,invalidations:34,...overrides
});
const sample = (overrides={}) => ({
    sampledAt:Date.now(), uptimeSeconds:1000, heapUsedBytes:134217728, heapMaxBytes:536870912,
    poolActive:2, poolMax:12, poolPending:0, activeStreams:23, requests60s:817,
    errors60s:0, slowRequests60s:0, slowSql60s:0, overdueGroups:0, oldestOverdueSeconds:0,
    ...overrides
});

async function admin({hash='operations',identity,read,useLive=false}={}) {
    const calls = [];
    const p = page('/admin.html#'+hash,async (url,options) => {
        calls.push({url,options});
        const response = read?.(url);
        if (response) return response;
        if (url === '/api/me') return identity || json({roleCode:'admin',userId:19,loginName:'admin-test'});
        if (url === '/api/admin/platform') return json({applications:[],shops:[],categories:[]});
        if (url === path) return json(sample());
        if (url === cachePath) return json(cacheSample());
        return json({},404);
    },{useLive});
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
        reads:()=>calls.filter(c=>c.url === path),cacheReads:()=>calls.filter(c=>c.url === cachePath)};
}

test('GG-034 入驻审核先核对管理员角色，顾客不能读取或显示旧会话的申请',async () => {
    const p = await admin({hash:'applications',useLive:true,
        identity:json({roleCode:'customer',userId:35,loginName:'buyer'}),
        read:url=>url==='/api/admin/platform' && json({shops:[],categories:[],applications:[
            {applicationId:12,shopName:'旧申请',loginName:'店主',status:'PENDING',
                requestedAt:'2026-12-20T11:30:00',introduction:'申请开店'}
        ]})});
    assert.doesNotMatch(p.get('applications').textContent,/旧申请/);
    assert.equal(p.get('platform').hidden,true);
    assert.deepEqual(p.calls.map(c=>c.url),['/api/me']);
    assert.equal(p.sources.length,0);
});

test('GG-034 首次读取平台带上核实的账号，身份未返回前不读业务或开流',async () => {
    let release;
    const p = await admin({hash:'applications',useLive:true,read:url =>
        url==='/api/me' && new Promise(resolve=>{release=resolve;})});
    assert.deepEqual(p.calls.map(c=>c.url),['/api/me']);
    assert.equal(p.sources.length,0);
    release(json({roleCode:'admin',userId:19,loginName:'admin-test'}));
    await settle();
    assert.equal(p.calls.find(c=>c.url==='/api/admin/platform').options.headers['X-Expected-User'],'19');
    assert.equal(p.get('platform').hidden,false);
    assert.equal(p.sources.length,1);
});

test('GG-034 入驻审核首次读取平台 503 可从管理区外重试，恢复时仍绑定同一个账号',async () => {
    let offline=true;
    const p = await admin({hash:'applications',useLive:true,read:url=>
        url==='/api/admin/platform' && offline && json({},503)});
    assert.equal(p.get('platform').hidden,true);
    const retry=p.get('message').querySelector('button');
    assert.ok(retry);
    assert.equal(p.sources.length,0);
    offline=false;
    await retry.click();
    await settle();
    assert.equal(p.get('platform').hidden,false);
    assert.equal(p.sources.length,1);
    assert.ok(p.calls.slice(1).every(c=>c.options.headers['X-Expected-User']==='19'));
});

test('GG-034 管理员身份读取 503 后不开流，重试恢复单连接，换号后停止重连',async () => {
    let offline=true,switched=false;
    const p = await admin({useLive:true,read:url=>{
        if (url==='/api/me' && offline) return json({},503);
        if (url==='/api/admin/conversations/unread') return switched ? json({},403) : json({unreadCount:2});
    }});
    await p.tick(30000);
    assert.equal(p.sources.length,0);
    offline=false;
    await p.get('message').querySelector('button').click();
    await settle();
    assert.equal(p.sources.length,1);
    p.source().onopen();
    await p.tick();
    assert.equal(p.get('desk-unread').textContent,'2');
    switched=true;
    p.source().onerror();
    await p.tick(30000);
    assert.equal(p.get('platform').hidden,true);
    assert.equal(p.sources.length,1);
    assert.equal(p.source(),undefined);
    assert.ok(p.calls.every(c=>(c.options.method ?? 'GET')==='GET'));
});

test('GG-034 管理员重连收到 403 后丢弃之前发出的未读数回执',async () => {
    let switched=false,finish;
    const p=await admin({hash:'applications',useLive:true,read:url=>{
        if (url==='/api/admin/conversations/unread') return new Promise(resolve=>{finish=resolve;});
        if (switched && url==='/api/admin/platform') return json({},403);
    }});
    switched=true;
    p.source().onopen();
    await p.tick();
    assert.equal(p.get('platform').hidden,true);
    finish(json({unreadCount:17}));
    await settle();
    assert.equal(p.get('desk-unread').hidden,true);
    assert.equal(p.get('desk-unread').textContent,'0');
});

test('运行监控直接进入只取身份和监控，手动刷新不再读取平台业务数据',async () => {
    const p = await admin();
    assert.deepEqual(p.calls.map(c=>c.url),['/api/me',path,cachePath]);
    assert.equal(p.reads()[0].options.headers['X-Expected-User'],'19');
    assert.equal(p.get('platform').hidden,false);
    assert.match(p.get('desk-title').textContent,/运行监控/);
    assert.equal(p.link('operations').attrs['aria-current'],'page');
    assert.match(p.monitor.textContent,/817/);
    await p.get('refresh').click();
    await settle();
    assert.deepEqual(p.calls.map(c=>c.url),['/api/me',path,cachePath,path,cachePath]);
    for (const {options} of p.cacheReads()) {
        assert.equal(options.headers['X-Expected-User'],'19');
        assert.equal(options.cache,'no-store');
        assert.equal(options.method ?? 'GET','GET');
    }
});

test('缓存面板区分各层计数、容量和累计范围，忽略非约定信息',async () => {
    const data = cacheSample({key:'private-key',detail:'internal failure'});
    const p = await admin({read:url=>url===cachePath && json(data)});
    const text = p.monitor.textContent;
    assert.match(text,/多级/);
    assert.match(text,/进程.*累计|累计.*进程/);
    for (const pattern of [/列表.*128/,/详情.*512/,/条目.*276/,/L1.*命中2,201/,/未命中422/,
        /淘汰51/,/合并32/,/L2.*命中290/,/未命中98/,/错误2/,/数据库加载100/,/失效34/]) {
        assert.match(text,pattern);
    }
    assert.doesNotMatch(text,/private-key|internal failure/);
});

test('支持关闭、单层及多级缓存，零值正常显示，非法数据只标记缓存过期',async () => {
    let data = cacheSample({mode:'off',l1Hits:0,l2Errors:0});
    const p = await admin({read:url=>url===cachePath && json(data)});
    assert.match(p.monitor.textContent,/关闭/);
    assert.match(p.monitor.textContent,/命中0/);
    for (const [mode,label] of [['local',/仅本地/],['redis',/仅 Redis/],['tiered',/多级/]]) {
        data = cacheSample({mode});
        await p.tick(10000);
        assert.match(p.monitor.textContent,label);
    }
    for (const bad of [{mode:'unsupported'},{l1Misses:-1},{dbLoads:null},{l2Errors:1.5},{pageLimit:'128'}]) {
        data = cacheSample({...bad,l1Hits:16372});
        await p.tick(10000);
        assert.match(p.monitor.textContent,/过期/);
        assert.match(p.monitor.textContent,/2,201/);
        assert.doesNotMatch(p.monitor.textContent,/16,372|unsupported/);
        assert.match(p.monitor.textContent,/未触发告警/);
    }
    data = cacheSample({l1Hits:3210});
    await p.tick(10000);
    assert.match(p.monitor.textContent,/3,210/);
    assert.doesNotMatch(p.monitor.textContent,/过期/);
});

test('缓存接口首次失败不妨碍查看运行读数，手动刷新可恢复',async () => {
    let failed = true;
    const p = await admin({read:url=>url===cachePath && failed && json({detail:'private error'},503)});
    assert.match(p.monitor.textContent,/817/);
    assert.match(p.monitor.textContent,/缓存.*失败/);
    assert.doesNotMatch(p.monitor.textContent,/private error/);
    failed = false;
    await p.get('refresh').click();
    await settle();
    assert.match(p.monitor.textContent,/2,201/);
    assert.doesNotMatch(p.monitor.textContent,/失败/);
});

test('缓存挂起时原监控照常自动刷新，超时后恢复并忽略迟到的旧响应',async () => {
    let release, count=810;
    const p = await admin({read:url=>{
        if (url===path) return json(sample({requests60s:++count}));
        if (url===cachePath && !release) return new Promise(resolve=>{release=resolve;});
    }});
    assert.equal(p.cacheReads().length,1);
    assert.match(p.monitor.textContent,/811/);
    await p.tick(10000);
    assert.equal(p.cacheReads().length,1);
    assert.match(p.monitor.textContent,/812/);
    await p.tick(5000);
    assert.equal(p.cacheReads()[0].options.signal.aborted,true);
    assert.match(p.monitor.textContent,/缓存.*超时/);
    await p.tick(5000);
    assert.equal(p.cacheReads().length,2);
    assert.match(p.monitor.textContent,/2,201/);
    release(json(cacheSample({l1Hits:6381})));
    await settle();
    assert.doesNotMatch(p.monitor.textContent,/6,381|超时/);
});

test('客户端时钟回拨后，缓存仍按请求先后刷新，不使用额外的时间字段覆盖结果',async () => {
    let data = cacheSample();
    const p = await admin({read:url=>url===cachePath && json(data)});
    p.context.Date = class extends Date {
        static now() { return Date.now()-3600000; }
    };
    data = cacheSample({l1Hits:4379,sampledAt:1});
    await p.tick(10000);
    assert.match(p.monitor.textContent,/4,379/);
    assert.doesNotMatch(p.monitor.textContent,/2,201/);
});

test('隐藏取消缓存读取，恢复后旧响应无权终止新采样',async () => {
    let release;
    const p = await admin({read:url=>{
        if (url===cachePath && !release) return new Promise(resolve=>{release=resolve;});
    }});
    assert.equal(p.cacheReads().length,1);
    p.visible(false);
    assert.equal(p.cacheReads()[0].options.signal.aborted,true);
    assert.equal(p.monitor.textContent,'');
    await p.tick(25000);
    assert.equal(p.cacheReads().length,1);
    p.visible(true);
    await settle();
    assert.match(p.monitor.textContent,/2,201/);
    release(json({},403));
    await settle();
    assert.equal(p.get('platform').hidden,false);
    assert.match(p.monitor.textContent,/2,201/);
});

for (const status of [401,403]) {
    test('缓存先发现身份失效 '+status+' 时同时清空并停止两类读数',async () => {
        let denied=false;
        const p = await admin({read:url=>url===cachePath && denied && json({},status)});
        assert.match(p.monitor.textContent,/2,201/);
        denied=true;
        await p.tick(10000);
        assert.equal(p.get('platform').hidden,true);
        assert.equal(p.monitor.textContent,'');
        await p.tick(20000);
        assert.equal(p.cacheReads().length,2);
        assert.equal(p.reads().length,2);
    });
}

test('从入驻审核点击进入，切回业务页清空采样并停止刷新，再返回重读',async () => {
    const p = await admin({hash:'applications'});
    assert.equal(p.reads().length,0);
    assert.equal(p.cacheReads().length,0);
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
    assert.equal(p.cacheReads().length,1);
    p.location.hash='#operations';
    p.window.dispatchEvent(new Event('hashchange'));
    await settle();
    assert.equal(p.reads().length,2);
    assert.equal(p.cacheReads().length,2);
    assert.match(p.monitor.textContent,/817/);
});

test('匿名和顾客直达均不发起采样，也不会绘制后台',async () => {
    for (const identity of [json({},401),json({roleCode:'customer',userId:21,loginName:'buyer-test'})]) {
        const p = await admin({identity});
        await p.tick(12000);
        assert.equal(p.get('platform').hidden,true);
        assert.equal(p.get('login').hidden,false);
        assert.equal(p.reads().length,0);
        assert.equal(p.cacheReads().length,0);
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
    let finish,finishCache,hold=false;
    const p = await admin({read:url => {
        if (url === '/api/admin/conversations/unread') return json({},403);
        if (url === path && hold) return new Promise(resolve => finish=resolve);
        if (url === cachePath && hold) return new Promise(resolve => finishCache=resolve);
    }});
    assert.equal(p.reads().length,1);
    hold=true;
    p.get('refresh').click();
    await settle();
    await p.context.live('messages');
    assert.equal(p.monitor.textContent,'');
    assert.equal(p.get('platform').hidden,true);
    assert.equal(p.reads()[1].options.signal.aborted,true);
    assert.equal(p.cacheReads()[1].options.signal.aborted,true);
    finish(json(sample({requests60s:222})));
    finishCache(json(cacheSample({l1Hits:3321})));
    await settle();
    p.window.dispatchEvent(new Event('hashchange'));
    await p.tick(20000);
    assert.equal(p.monitor.textContent,'');
    assert.equal(p.get('platform').hidden,true);
    assert.equal(p.reads().length,2);
    assert.equal(p.cacheReads().length,2);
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
    assert.equal(p.cacheReads().length,1);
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
