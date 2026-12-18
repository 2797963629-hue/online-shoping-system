// Exercise the actual driver and its JSON report with a virtual clock and no network.
'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const script = readFileSync(join(__dirname,'customer_load.cjs'),'utf8');

async function scenario({storefront=true, stale=false, missFirst=false, missFollowup=false,
    slow=false, wrongUser=false}={}) {
    const ids = Array.from({length:1001}, (_,i)=>i+1);
    const config = {users:20, rps:2, seconds:60, productId:2000, keyword:'sample', ids,
        streams:true, storefront, categoryIds:[10,20], triggerId:801};
    const reports = [], connections = [], sessions = new Map(), timers = new Set(), reads = [];
    let clock = 0, trigger;
    function later(fn, delay) {
        const timer = {fn, due:clock+delay};
        timers.add(timer);
        return timer;
    }
    async function sleep(ms) {
        clock += Math.max(ms,20);
        assert.ok(clock<90000, 'driver did not drain');
        for (const t of timers) if (clock>=t.due) { timers.delete(t); t.fn(); }
    }
    function notify(id,...topics) {
        const stream = sessions.get('id='+id).stream;
        stream.emit('data','event:change\ndata:{"top');
        stream.emit('data','ics":'+JSON.stringify(topics)+'}\n\n');
    }
    function report(line) {
        const event = JSON.parse(line);
        reports.push(event);
        if (event.phase==='change') {
            trigger = clock;
            for (let i=1; i<=20; i++) if (!(missFirst && i===1)) notify(i,'catalog');
            if (missFollowup) later(()=>notify(2,'catalog'),7960);
            later(()=>notify(1,'catalog'),57960); // The last batch runs AFTER second 60.
        }
    }
    function response() {
        return Object.assign(new EventEmitter(),{statusCode:200,headers:{},setEncoding(){}});
    }
    const http = {
        Agent:class { destroy(){} },
        get({path,headers}, receive) {
            connections.push({path,headers});
            const res = response();
            sessions.get(headers.Cookie).stream = res;
            res.headers['content-type'] = 'text/event-stream';
            receive(res);
            res.emit('data','event:ready\ndata:{}\n\n:keepalive\n\n');
            return new EventEmitter();
        },
        request({path,headers},receive) {
            const req = new EventEmitter();
            req.end = body => {
                const res = response(), user = sessions.get(headers.Cookie);
                const id = user?.userId;
                let data = {}, delay = 0;
                if (path==='/api/accounts') {
                    const cookie = 'id='+(sessions.size+1);
                    data = {loginName:JSON.parse(body).loginName,userId:sessions.size+1,roleCode:'customer'};
                    sessions.set(cookie,{...data});
                    res.headers['set-cookie'] = [cookie+'; HttpOnly'];
                } else if (path==='/api/me') data = {userId:id,loginName:user.loginName};
                else if (path==='/api/me/addresses') data = [{addressId:17,revision:1}];
                else if (path==='/api/orders') {
                    data = {productId:2000,orderAmount:1,payStatus:'UNPAID',groupId:2};
                    if (storefront) {
                        notify(id,'orders','catalog');
                        for (let i=2; i<=20; i++) if (!(missFollowup && i===2)) notify(i,'catalog');
                        later(()=>notify(1,'catalog'),60); // Must not move the first deadline.
                    } else notify(id,'orders');
                } else if (path.endsWith('/pay')) notify(id,'orders');
                else if (path==='/api/me/cart/2000') notify(wrongUser && id===2 ? 6 : id,'cart');
                else if (path==='/api/me/cart') data = [{productId:2000,quantity:1}];
                else if (path.startsWith('/products/page?')) {
                    const params = new URL(path,'http://localhost').searchParams;
                    const page = +params.get('page'), start = (page-1)*24;
                    data = {page, pageSize:24, total:1001,
                        items:ids.slice(start,start+24).map(productId=>({productId,stockQty:stale ? 1 : 2}))};
                    if (params.get('includeCategories')==='true') {
                        data.categories = [{categoryId:10},{categoryId:20}];
                        reads.push({id,at:clock-trigger});
                        if (id===1 && !user.injected && clock-trigger>=8000) {
                            user.injected = true;
                            notify(id,'catalog');
                            notify(id,'catalog'); // In flight, must cause exactly one more read.
                        }
                        if (slow) delay=1100;
                    }
                } else if (path.startsWith('/products/')) data = {productId:Number(path.split('/')[2])};
                else throw new Error(path);
                const finish = () => {
                    receive(res);
                    res.emit('data',JSON.stringify(data));
                    res.emit('end');
                    req.emit('close');
                };
                if (delay) later(finish,delay);
                else finish();
            };
            return req;
        }
    };
    const modules = {'node:http':http, 'node:timers/promises':{setTimeout:sleep},
        'node:perf_hooks':{performance:{now:()=>clock}}, 'node:fs':{readFileSync:()=>JSON.stringify(config)},
        'node:os':{freemem:()=>1024**3}, 'node:crypto':require('node:crypto')};
    await vm.runInNewContext(script,{require:key=>modules[key],console:{log:report},process:{},
        Math:Object.assign(Object.create(Math),{random:()=>0}),setTimeout:later,clearTimeout:t=>timers.delete(t)});
    return {reports,reads,connections,summary:reports.at(-1)};
}

test('one Cookie-only storefront stream per user, including mixed and split frames',async () => {
    const {connections,reports,summary} = await scenario();
    assert.equal(connections.length,20);
    for (const {path,headers} of connections) {
        assert.equal(path,'/api/events?scope=storefront&expectedUserId='+headers.Cookie.slice(3));
        assert.equal(headers['X-Expected-User'],undefined);
    }
    assert.equal(reports.filter(r=>r.phase==='change').length,1);
    assert.equal(reports.find(r=>r.notifications)?.notifications,6);
    assert.equal(summary.overall.count,120);
    assert.equal(summary.passed,true);
});

test('one fixed deadline per batch, one follow-up after in-flight changes, no lost tail',async () => {
    const {reads,summary} = await scenario();
    assert.equal(reads.length,42);
    assert.deepEqual(reads.filter(r=>r.id===1).map(r=>r.at).slice(0,2),[120,8120]);
    assert.equal(summary.catalog.events,44);
    assert.equal(summary.catalog.initial,20);
    assert.equal(summary.catalog.tail,1);
    assert.equal(summary.catalog.tailDue,1);
    assert.equal(summary.initialRefresh?.count,20);
    assert.equal(summary.laterRefresh?.count,22);
    assert.equal(summary.refresh.count,42);
    assert.equal(summary.passed,true);
});

for (const fault of ['stale','missFirst','missFollowup','slow','wrongUser']) {
    test('storefront fails independently on '+fault,async () => {
        const {summary,reports} = await scenario({[fault]:true});
        assert.equal(summary.overall.count,120);
        if (fault==='stale') assert.ok(summary.failures['refresh-invalid-response']>0);
        if (fault==='missFirst') assert.equal(summary.catalog?.initial,19);
        // A notification received before the first order cannot substitute
        // for an order-related notification, even if its read runs later.
        if (fault==='missFollowup') assert.equal(summary.catalog?.followup,19);
        if (fault==='slow') assert.ok(summary.refresh?.p99>=1100);
        if (fault==='wrongUser') assert.equal(reports.find(r=>r.notifications)?.mismatches,2);
        assert.equal(summary.passed,false);
    });
}

test('legacy private subscription sends no broadcast trigger or rereads',async () => {
    const {reports,connections,summary,reads} = await scenario({storefront:false});
    assert.equal(summary.passed,true);
    assert.equal(connections[0].path,'/api/events?scope=customer');
    assert.ok(!reports.some(r=>r.phase==='change'));
    assert.equal(reads.length,0);
});
