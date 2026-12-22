'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const {join} = require('node:path');
const driver = readFileSync(join(__dirname,'customer_load.cjs'),'utf8');
const config = {port:18121,users:20,rps:2,productId:2000,keyword:'sample',
    ids:Array.from({length:100},(_,i)=>i+1),streams:false,storefront:false};

// Fail at the very first registration. No network, regardless of the input address.
async function firstRequest(appHost,env={},options={}) {
    const requests = [], events = [];
    const http = {
        Agent:class { constructor(options) { Object.assign(this,options); } destroy() {} },
        request({host,agent}) {
            requests.push({host,maxSockets:agent.maxSockets});
            throw new Error();
        }
    };
    const modules = {'node:http':http,'node:fs':{readFileSync:()=>JSON.stringify({...config,appHost,...options})}};
    await vm.runInNewContext(driver,{process:{env},console:{log:s=>events.push(JSON.parse(s))},
        require:key=>modules[key]??require(key)});
    assert.equal(events.at(-1).passed,false);
    return requests[0];
}

test('registration honors the private application address and socket budget',async ()=>{
    assert.deepEqual(await firstRequest(),{host:'127.0.0.1',maxSockets:192});
    for (const host of ['127.0.0.1','10.1.2.3','172.16.1.1','172.31.2.3','192.168.0.3'])
        assert.deepEqual(await firstRequest(host,{GOUGO_LOAD_SOCKETS:'512'}),{host,maxSockets:512});
});

test('invalid addresses and budgets stop before registration',async ()=>{
    for (const host of [null,'','localhost','10.1.2.256','127.1','127.0.0.2','172.15.1.1','172.32.1.1',
        '192.169.0.1','192.168.001.3','8.8.8.8','0.0.0.0','10.0.0.1:8000','10.0.0.1\n'])
        assert.equal(await firstRequest(host),undefined,String(host));
    for (const env of [{GOUGO_LOAD_WORKERS:'3'},{GOUGO_LOAD_WORKERS:'2',GOUGO_LOAD_LIMIT:'1'},
        {GOUGO_LOAD_WORKERS:'4',GOUGO_LOAD_SOCKETS:'3'},{GOUGO_LOAD_SOCKETS:'0'},
        {GOUGO_LOAD_LIMIT:'-1'},{GOUGO_LOAD_LIMIT:'4.5'},{GOUGO_LOAD_LIMIT:''}])
        assert.equal(await firstRequest(undefined,env),undefined,JSON.stringify(env));
});

const {spawn} = require('node:child_process');
const http = require('node:http');
const {once} = require('node:events');
const modulePath = join(__dirname,'customer_workers.cjs');
const {EventEmitter} = require('node:events');
const storefront = {streams:true,storefront:true,categoryIds:[7],triggerId:99};

test('split setup requires dual workers even on a private storefront',async ()=>{
    assert.equal(await firstRequest('10.1.2.3',{GOUGO_SPLIT_SETUP:'1'},storefront),undefined);
});

test('unsupported warm-read settings stop before registration',async ()=>{
    for (const env of [{GOUGO_WARM_READS:'1'},{GOUGO_WARM_READS:'yes'},
            {GOUGO_WARM_READS:'1',GOUGO_LOAD_WORKERS:'4'}]) {
        assert.equal(await firstRequest(undefined,env,storefront),undefined);
    }
    assert.equal(await firstRequest(undefined,{GOUGO_WARM_READS:'1',GOUGO_LOAD_WORKERS:'2'}),undefined);
});

function simulatedWorkers(warm=false, clock=process, splitSetup=false) {
    const children = [], timers = new Map(), reports = [], mod = {};
    function fork() {
        const child = new EventEmitter();
        child.sent = [];
        child.send = msg=>child.sent.push(msg);
        child.kill = ()=>{child.killed = true;};
        children.push(child);
        return child;
    }
    vm.runInNewContext(readFileSync(modulePath,'utf8'),{
        require:()=>({fork}),process:clock,module:mod,__filename:modulePath,
        setInterval,clearInterval,
        setTimeout(fn,ms){timers.set(fn,ms);return fn;},
        clearTimeout(fn){timers.delete(fn);}
    });
    const result = mod.exports.coordinate({config:{users:2,seconds:900,streams:true,storefront:true},n:2,warm,splitSetup,
        resources(){},onStart(){},write(){},report:msg=>reports.push(msg)});
    const send = (type,data={})=>children.forEach((c,i)=>c.emit('message',{type,ids:[i],cookies:[i],...data}));
    return {result,children,reports,timers,send};
}

test('split setup waits for both profile drains before warm reads and reports their sum separately',async ()=>{
    const {result,children,reports,timers,send} = simulatedWorkers(true,process,true);
    try {
        assert.deepEqual([...timers.values()],[3600000]);
        send('prepared');
        children[1].emit('message',{type:'drained',keepAliveProfiles:4});
        assert.deepEqual([...timers.values()],[3600000]);
        assert.equal(children[1].sent.length,2);
        children[0].emit('message',{type:'drained',keepAliveProfiles:7});
        assert.deepEqual([...timers.values()],[180000]);
        assert.equal(children[1].sent.length,3);
        send('warmed',{warmProfiles:1,warmPages:1});
        assert.deepEqual([reports[0].keepAliveProfiles,reports[0].warmProfiles,reports[0].warmPages],[11,2,2]);
        assert.deepEqual([...timers.values()],[60000]);
    } finally {
        children[0].emit('exit',1);
        await result.catch(()=>{});
    }
});

test('a duplicate drain cannot release warm reads on behalf of another worker',async ()=>{
    const {result,children,send} = simulatedWorkers(true,process,true);
    send('prepared');
    for (let i=0;i<2;i++) children[0].emit('message',{type:'drained',keepAliveProfiles:0});
    await assert.rejects(result,/invalid-response/);
});

test('warm phase has a separate timeout and releases subscriptions only after both shards finish',async ()=>{
    const {result,children,reports,timers,send} = simulatedWorkers(true);
    try {
        assert.deepEqual([...timers.values()],[900000]);
        send('prepared');
        assert.equal(reports.length,0);
        assert.ok([...timers.values()].some(ms=>ms>60000 && ms<=300000));
        const finish = rank=>children[rank].emit('message',{type:'warmed',warmProfiles:1,warmPages:1});
        finish(0);
        assert.equal(reports.length,0);
        finish(1);
        assert.deepEqual([...timers.values()],[60000]);
        assert.equal(reports.length,1);
        assert.equal(Object.hasOwn(reports[0],'keepAliveProfiles'),false);
        assert.deepEqual([reports[0].warmProfiles,reports[0].warmPages],[2,2]);
        assert.equal(children[0].sent.at(-1).first,true);
        assert.equal(children[1].sent.length,2); // initial config and warm phase only
        const [timer] = timers.keys();
        children[0].emit('message',{type:'firstReady',ready:1,attempted:1,disconnected:0});
        assert.equal(children[1].sent.length,3);
        assert.ok(timers.has(timer),'first connection must not reset the overall handshake timeout');
        assert.ok(!reports.some(r=>r.ready));
    } finally {
        children[0].emit('exit',1);
        await result.catch(()=>{});
    }
});

test('restock waits for every armed worker and successful results are acknowledged before exits',async ()=>{
    let ms = 1000;
    const {result,children,reports,timers,send} = simulatedWorkers(false,{
        hrtime:{bigint:()=>BigInt(ms)*1000000n},execPath:process.execPath,argv:process.argv
    });
    try {
        send('prepared');
        assert.equal(children[0].sent.at(-1).first,true);
        assert.equal(children[1].sent.length,1);
        children[0].emit('message',{type:'firstReady',ready:1,attempted:1,disconnected:0});
        send('subscribed',{ready:1,disconnected:0,minFree:640});
        assert.equal(reports.find(r=>r.ready).ready,2);
        const [change] = [...timers].find(([,ms])=>ms===2250);
        ms += 2250;
        change();
        const changes = ()=>reports.filter(r=>r.phase==='change').length;
        assert.equal(changes(),0);
        children[1].emit('message',{type:'armed'});
        assert.equal(changes(),0);
        ms += 15;
        children[0].emit('message',{type:'armed'});
        assert.equal(changes(),1);
        assert.equal(reports.find(r=>r.phase==='change').at_ms,2000,
            'use the same origin as restockToRead, including worker acknowledgement time exactly once');
        assert.ok([...timers.values()].some(ms=>ms>=900000 && ms<=1020000));
        send('orders',{times:[10100]});
        send('result',{result:{confirmed:1}});
        for (const child of children) {
            assert.equal(child.sent.at(-1).ack,'result');
            child.emit('exit',0);
        }
        assert.equal((await result).results.length,2);
    } finally {
        children[0].emit('exit',1);
        await result.catch(()=>{});
    }
});

test('another shard cannot release the first real stream barrier',async ()=>{
    const {result,children,send} = simulatedWorkers();
    send('prepared');
    children[1].emit('message',{type:'firstReady',ready:1,attempted:1,disconnected:0});
    await assert.rejects(result,/invalid-response/);
    assert.ok(children.every(c=>c.killed));
});

test('registration watchdog stops all workers if a barrier is never reached',async ()=>{
    const {result,children,timers} = simulatedWorkers();
    try {
        const [timer] = [...timers.keys()];
        assert.equal(typeof timer,'function');
        timer();
        await assert.rejects(result,/worker-timeout/);
        assert.ok(children.every(c=>c.killed));
    } finally {
        children[0].emit('exit',1);
        await result.catch(()=>{});
    }
});

test('worker startup preserves the sanitized network failure code',async ()=>{
    const server = http.createServer();
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const {port} = server.address();
    await new Promise(resolve=>server.close(resolve));
    const run = require('node:child_process').spawnSync(process.execPath,[join(__dirname,'customer_load.cjs')],{
        env:{...process.env,GOUGO_LOAD_WORKERS:'2'},input:JSON.stringify({...config,port}),timeout:10000
    });
    assert.equal(run.status,1);
    assert.equal(JSON.parse(run.stdout).error,'ECONNREFUSED');
});
test('20-person blocks rotate order, cart and read slots across workers without multiplying budgets',()=>{
    const {owner,share} = require(modulePath);
    for (const n of [2,4]) {
        const buyers = Array(n).fill(0), add = Array(n).fill(0);
        for (let i=0;i<10000;i++) {
            const rank = owner(i,n);
            if (i%20===0) buyers[rank]++;
            if (i%20>=1 && i%20<=4) add[rank]++;
        }
        assert.deepEqual(buyers,Array(n).fill(500/n));
        assert.deepEqual(add,Array(n).fill(2000/n));
    }
    assert.deepEqual([0,1,2,3].map(i=>share(193,i,4)),[49,48,48,48]);
});

test('only dual-process ten-thousand-user handshakes smooth the original connection rate',()=>{
    const {streamBatch} = require(modulePath);
    for (const [users,n,size,delay] of [[10000,2,10,30],[10000,4,25,150],[10000,1,100,150],[20,2,50,150]]) {
        assert.deepEqual(streamBatch(users,n),{size,delay});
        assert.equal(size*n*150,100*delay);
    }
});

test('peak is taken across overlapping intervals and writes in global chronological order',()=>{
    const {timeline} = require(modulePath);
    const events = [];
    const clock = timeline(2,(at,initial)=>events.push([at,initial]));
    clock.accept(1,{times:[20,50,70,1200],codes:[1,4,2,1]});
    clock.accept(0,{times:[10,30,40,60,1100,1150],codes:[1,3,1,2,3,2]});
    clock.accept(1,{times:[1300],codes:[2]});
    assert.equal(clock.finish(),3);
    assert.deepEqual(events,[[30,true],[50,false],[1100,true]]);
});

test('global histogram retains every observation from disjoint and overlapping delay bands',()=>{
    const {mergeHistogram} = require(modulePath);
    const total = {count:0,blocks:[]};
    const a = new Uint32Array(1000), b = new Uint32Array(1000), slow = new Uint32Array(1000);
    a[123] = 93;
    b[123] = 1;
    slow[456] = 6;
    mergeHistogram(total,{count:93,blocks:[a]});
    mergeHistogram(total,{count:7,blocks:[b,,slow]});
    assert.equal(total.count,100);
    assert.equal(total.blocks[0][123],94);
    assert.equal(total.blocks[2][456],6);
});

test('follow-ups depend on the actual first order, including broadcasts on non-buying workers',()=>{
    const {coverage} = require(modulePath);
    const reads = coverage(2,3,100);
    reads.mark(0,10099); // pre-order
    reads.mark(1,10110); // first order delayed to 10120
    reads.mark(0,10121);
    reads.mark(0,70110); // before the second order
    reads.mark(1,70111); // counts in previous period
    reads.mark(1,70130);
    reads.mark(1,70131); // same user/minute
    reads.mark(0,130120);
    assert.deepEqual(reads.totals([10120,70120,130120]),[2,1,1]);
});

test('the two precise audiences cover each required global index once even when pages differ',()=>{
    const {catalogAudience} = require(modulePath);
    const fixture = {users:10000,ids:Array.from({length:1002},(_,i)=>i+1),
        triggerId:802,productId:1002};
    const total = catalogAudience(fixture);
    const parts = [0,1].map(rank=>catalogAudience(fixture,rank,2));
    assert.deepEqual(parts.map(p=>[p.initial.size,p.followup.size]),[[121,120],[118,118]]);
    assert.deepEqual([total.initial.size,total.followup.size],[239,238]);
    for (const key of ['initial','followup']) {
        assert.deepEqual(new Set(parts.flatMap(p=>[...p[key]])),total[key]);
        assert.equal(parts[0][key].size+parts[1][key].size,total[key].size);
    }
    assert.deepEqual([...total.initial].slice(0,4),[0,33,75,117]);
    assert.deepEqual([...total.followup].slice(0,4),[41,83,125,167]);
    assert.deepEqual(catalogAudience({...fixture,productId:801}).followup,total.initial);
});

async function runDriver(t,handler,{workers=2,options={},change=()=>{},warm='0'}={}) {
    const server = http.createServer(handler);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const node = spawn(process.execPath,[join(__dirname,'customer_load.cjs')],{
        env:{...process.env,GOUGO_LOAD_WORKERS:String(workers),GOUGO_LOAD_SOCKETS:'192',GOUGO_LOAD_LIMIT:'384',
            GOUGO_WARM_READS:warm}
    });
    t.after(()=>{node.kill();server.closeAllConnections();server.close();});
    const exit = once(node,'close');
    node.stdin.end(JSON.stringify({...config,...options,port:server.address().port}));
    const reports = [];
    const lines = require('node:readline').createInterface({input:node.stdout});
    for await (const line of lines) {
        const event = JSON.parse(line);
        reports.push(event);
        if (event.phase==='change') change();
    }
    return {reports,summary:reports.at(-1),code:(await exit)[0]};
}

// Stop at the SSE handshake so that the ordinary suite can verify the full
// two-process pre-measurement phase without running a timed load.
for (const fault of ['none','identity','stock','category','page']) {
    test('warm reads verify both responses before SSE: '+fault,{timeout:10000},async t=>{
        const sessions = new Map(), profiles = [], pages = [];
        let active = 0, peak = 0, streams = 0, firstStream;
        const {reports,code,summary} = await runDriver(t,async (req,res)=>{
            let body = '';
            for await (const chunk of req) body += chunk;
            const url = new URL(req.url,'http://localhost');
            if (url.pathname==='/api/accounts') {
                const userId = sessions.size+1;
                const data = {userId,roleCode:'customer',loginName:JSON.parse(body).loginName};
                sessions.set('id='+userId,data);
                res.setHeader('Set-Cookie','id='+userId);
                return res.end(JSON.stringify(data));
            }
            if (url.pathname==='/api/me/addresses') return res.end('[{"addressId":1,"revision":1}]');
            if (url.pathname==='/api/events') {
                streams++;
                firstStream ??= [profiles.length,pages.length,active];
                res.writeHead(500);
                return res.end();
            }
            assert.equal(sessions.size,20);
            assert.equal(req.method,'GET');
            const user = sessions.get(req.headers.cookie);
            assert.equal(req.headers['x-expected-user'],String(user.userId));
            peak = Math.max(++active,peak);
            await new Promise(resolve=>setTimeout(resolve,5));
            active--;
            if (url.pathname==='/api/me') {
                profiles.push(user.userId);
                return res.end(JSON.stringify(fault==='identity' ? {...user,userId:0} : user));
            }
            assert.equal(url.pathname,'/products/page');
            assert.equal(url.searchParams.get('keyword'),'sample');
            assert.equal(url.searchParams.get('includeCategories'),'true');
            const page = +url.searchParams.get('page');
            pages.push(user.userId);
            res.end(JSON.stringify({page,pageSize:24,total:fault==='page' ? 101 : 100,
                categories:[{categoryId:fault==='category' ? 8 : 7}],
                items:config.ids.slice((page-1)*24,page*24).map(productId=>({productId,stockQty:fault==='stock' ? 2 : 1}))}));
        },{options:storefront,warm:'1'});
        assert.equal(code,1);
        assert.equal(summary.passed,false);
        assert.ok(peak>0 && peak<=16);
        const setup = reports.find(r=>r.setup_seconds!==undefined);
        if (fault==='none') {
            assert.equal(streams,1,`pre-SSE profiles=${profiles.length} pages=${pages.length} `+
                `attempted=${summary.attempted} error=${summary.error}`);
            assert.equal(summary.attempted,1);
            assert.equal(summary.error,'sse-HTTP-500');
            assert.equal(summary.readyScope,'worker');
            assert.equal(summary.expected,10);
            assert.equal(summary.ready,0);
            assert.ok(summary.disconnected>0 && summary.disconnected<=summary.attempted);
            assert.deepEqual(firstStream,[20,20,0]);
            assert.deepEqual([new Set(profiles).size,new Set(pages).size],[20,20]);
            assert.deepEqual([setup.warmProfiles,setup.warmPages],[20,20]);
            assert.ok(setup.warmSeconds>0);
        } else {
            assert.equal(streams,0);
            assert.equal(setup,undefined);
        }
    });
}

test('two shards wait for one complete ready frame and reuse that same connection',{timeout:10000},async t=>{
    const subscriptions = new Set();
    let accounts = 0, first, premature = 0, released = false, requests = 0;
    const {code,summary,reports} = await runDriver(t,async (req,res)=>{
        let body = '';
        for await (const chunk of req) body += chunk;
        if (req.url==='/api/accounts') {
            const userId = ++accounts;
            res.setHeader('Set-Cookie','id='+userId);
            return res.end(JSON.stringify({userId,loginName:JSON.parse(body).loginName,roleCode:'customer'}));
        }
        if (req.url==='/api/me/addresses') return res.end('[{"addressId":1,"revision":1}]');
        assert.ok(req.url.startsWith('/api/events?scope=storefront'));
        requests++;
        subscriptions.add(req.headers.cookie);
        res.setHeader('Content-Type','text/event-stream');
        if (!first) {
            first = res;
            res.write(':keepalive\n\nevent:ready\ndata:{}\n');
            // Only the server delays here, to model a split SSE frame.
            setTimeout(()=>{released=true;res.write('\n');},40);
        } else {
            if (!released) premature++;
            res.write('event:ready\ndata:{}\n\n');
            if (requests===20) first.end();
        }
    },{options:storefront});
    assert.equal(premature,0);
    assert.deepEqual([accounts,requests,subscriptions.size],[20,20,20]);
    assert.equal(code,1);
    assert.equal(summary.error,'sse-closed-after-ready');
    assert.equal(summary.disconnected,1);
    assert.ok(!reports.some(r=>r.phase==='change'));
});

test('distinct registrations across processes cannot reuse the same authenticated cookie', {timeout:10000},async t=>{
    let registrations = 0;
    const {code,summary} = await runDriver(t,async (req,res)=>{
        let body = '';
        for await (const chunk of req) body += chunk;
        if (req.url==='/api/accounts') {
            const userId = ++registrations;
            res.setHeader('Set-Cookie','id='+(userId<=2 ? 0 : userId));
            res.end(JSON.stringify({userId,roleCode:'customer',loginName:JSON.parse(body).loginName}));
        } else res.end('[{"addressId":1,"revision":1}]');
    });
    assert.equal(registrations,20);
    assert.equal(summary.accounts,20);
    assert.equal(code,1);
    assert.equal(summary.passed,false);
});

// Optional wall-clock test for a real 60-second load. CI's short tests use
// virtual clocks for the 3/15-minute cases and real forks for failed setups.
if (process.env.GOUGO_TEST_REAL_WORKERS==='1') {
    for (const [workers,users,warm] of [[2,20,'0'],[4,80,'0'],[2,20,'1']])
    test('complete storefront with '+workers+' processes warm='+warm,{timeout:90000},async t=>{
        const sessions = new Map();
        const change = (m,topics)=>m.stream.write('event:change\ndata:'+JSON.stringify({topics})+'\n\n');
        const broadcast = ()=>sessions.forEach(m=>change(m,['catalog']));
        let orders = 0, stockQty = 1;
        const {reports,summary,code} = await runDriver(t,async (req,res)=>{
            let body = '';
            for await (const chunk of req) body += chunk;
            const url = new URL(req.url,'http://localhost');
            const m = sessions.get(req.headers.cookie);
            let data = {};
            switch (url.pathname) {
                case '/api/accounts': {
                    const userId = sessions.size+1;
                    data = {userId,roleCode:'customer',loginName:JSON.parse(body).loginName};
                    sessions.set('id='+userId,{...data});
                    res.setHeader('Set-Cookie','id='+userId);
                    break;
                }
                case '/api/me/addresses': data = [{addressId:1,revision:1}]; break;
                case '/api/events':
                    m.stream = res;
                    res.setHeader('Content-Type','text/event-stream');
                    res.write('event:ready\ndata:{}\n\n:keepalive\n\n');
                    return;
                case '/api/me': data = {userId:m.userId,loginName:m.loginName}; break;
                case '/api/me/cart/2000': change(m,['cart']); break;
                case '/api/me/cart': data = [{productId:2000,quantity:1}]; break;
                case '/api/orders':
                    change(m,['orders']);
                    broadcast();
                    data = {orderId:++orders,productId:2000,quantity:1,salePrice:1,orderAmount:1,
                        payStatus:'UNPAID',groupId:orders};
                    break;
                case '/products/page': {
                    const page = +url.searchParams.get('page');
                    data = {page,pageSize:24,total:100,categories:[{categoryId:7}],
                        items:config.ids.slice((page-1)*24,page*24).map(productId=>({productId,stockQty}))};
                    break;
                }
                default:
                    if (url.pathname.endsWith('/pay')) change(m,['orders']);
                    else data = {productId:+url.pathname.split('/')[2]};
            }
            res.end(JSON.stringify(data));
        },{workers,warm,change:()=>{stockQty=2;broadcast();},options:{users,rps:users/10,...storefront}});
        const setup = reports.find(r=>r.setup_seconds!==undefined);
        if (warm==='1') assert.deepEqual([setup.warmProfiles,setup.warmPages],[users,users]);
        else assert.equal(setup.warmSeconds,undefined);
        assert.equal(code,0,JSON.stringify(summary));
        assert.equal(summary.passed,true);
        assert.deepEqual([summary.workers,summary.sockets,summary.limit],[workers,192,384]);
        assert.equal(summary.overall.count,users*6);
        assert.equal(summary.minutes[0].followup,users);
        assert.equal(summary.confirmed,users/20);
        assert.equal(summary.receiptProofs.length,users/20);
        assert.equal(summary.catalog.initial,users);
        assert.equal(summary.refresh.count,users*(1+users/20));
        assert.equal(summary.refreshPeak1s.all,users);
        assert.equal(reports.filter(r=>r.name).length,7);
        assert.equal(reports.filter(r=>r.phase==='change').length,1);
        assert.deepEqual(reports.filter(r=>r.ready).map(m=>m.ready),[users,users]);
    });
}
