// Exercise the actual driver and its JSON report with a virtual clock and no network.
'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {spawnSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const script = readFileSync(join(__dirname,'customer_load.cjs'),'utf8');

async function scenario({storefront=true, stale=false, missFirst=false, missFollowup=false,
    slow=false, wrongUser=false, seconds=60, duplicate=false, resetCart=false, missingMinute=false,
    duplicateCartEvent=false, delayStock=0, secretError=false, slowMiddle=false, refreshDelay=0,
    failPayment=false, lateInitial=false, readyName='ready', changeName='change', receipt={},
    freeMiB=()=>1024, firstPushTimes=[0], firstSendDelay=()=>0, failBeforeWrite=false, random=0,
    orderSendDelay=0, beforeOrderPush=7960, env={}, configOverrides={},streamFaults=[],closeAtBarrier=false,
    firstTimeout=false,pageChunks,observeParse,split,catalogData=()=>({}),diagnostics,shard,parts,
    itemStock=(at,qty)=>qty}={}) {
    const ids = configOverrides.ids ?? Array.from({length:1001}, (_,i)=>i+1);
    const config = {port:18121, users:20, rps:2, seconds, productId:2000, keyword:'sample', ids,
        streams:true, storefront, categoryIds:[10,20], triggerId:801,...configOverrides};
    const reports = [], connections = [], sessions = new Map(), timers = new Set(), reads = [];
    const orders = [], payments = [], proc = {env};
    let clock = 0, trigger;
    function later(fn, delay) {
        const timer = {fn, due:clock+delay};
        timers.add(timer);
        if (firstTimeout && delay===10000) queueMicrotask(()=>{
            if (timers.delete(timer)) { clock=timer.due; fn(); }
        });
        return timer;
    }
    async function sleep(ms) {
        clock += Math.max(ms,20);
        assert.ok(clock<seconds*1000+30000, 'driver did not drain');
        for (const t of timers) if (clock>=t.due) { timers.delete(t); t.fn(); }
    }
    function notify(id,...topics) {
        const stream = sessions.get('id='+id).stream;
        const extra = topics.includes('catalog') ? catalogData(id,clock-trigger,topics) : {};
        const data = JSON.stringify({topics,...extra});
        stream.emit('data','event:'+changeName+'\ndata:'+data.slice(0,5));
        stream.emit('data',data.slice(5)+'\n\n');
    }
    function report(line) {
        const event = JSON.parse(line);
        reports.push(event);
        if (event.phase==='change') {
            trigger = clock;
            for (let i=1; i<=sessions.size; i++) {
                if ((missFirst || lateInitial) && i===1) continue;
                for (const delay of firstPushTimes) {
                    if (delay) later(()=>notify(i,'catalog'),delay);
                    else notify(i,'catalog');
                }
            }
            // The buyer lives on shard zero. His order also reaches shard one.
            if (shard?.rank===1) later(()=>{
                for (let i=1;i<=sessions.size;i++) notify(i,'catalog');
            },8000);
            if (lateInitial) later(()=>notify(1,'catalog'),7980);
            if (missFollowup) later(()=>notify(2,'catalog'),beforeOrderPush);
            later(()=>notify(1,'catalog'),57960); // The read runs AFTER second 60.
            if (seconds>60) later(()=>notify(1,'catalog'),seconds*1000-2040);
        }
    }
    function response() {
        return Object.assign(new EventEmitter(),{statusCode:200,headers:{},setEncoding(){}});
    }
    const http = {
        Agent:class { constructor({maxSockets}) { this.maxSockets = maxSockets; this.requests = {}; } destroy(){} },
        get({path,headers}, receive) {
            const fault = streamFaults[connections.length];
            connections.push({path,headers});
            const res = response();
            const req = new EventEmitter();
            res.destroy = req.destroy = ()=>{res.emit('close');req.emit('close');};
            sessions.get(headers.Cookie).stream = res;
            res.headers['content-type'] = 'text/event-stream';
            if (typeof fault==='number') res.statusCode = fault;
            if (fault==='content-type') res.headers['content-type'] = 'private-secret/text/event-stream';
            if (fault?.code) {
                later(()=>{
                    req.emit('error',Object.assign(new Error('private-secret'),fault));
                    req.emit('close');
                },1);
                return req;
            }
            receive(res);
            if (fault==='before') { res.destroy(); return req; }
            res.emit('data','event:'+readyName+'\ndata:{}\n\n:keepalive\n\n');
            if (fault==='after') res.destroy();
            return req;
        },
        request({path,headers,agent},receive) {
            const req = new EventEmitter();
            req.end = body => {
                const reread = path.startsWith('/products/page?') && req.listenerCount('finish')>0;
                if (diagnostics) {
                    diagnostics[reread ? 'refresh' : 'base'].add(agent);
                    if (reread) agent.requests.test = [0,1,2];
                }
                const res = response(), user = sessions.get(headers.Cookie);
                const id = user?.userId;
                let data = {}, delay = 0, sendDelay = 0, onWrite;
                if (path==='/api/accounts') {
                    if (split) {
                        split.peak = Math.max(split.peak,++split.active);
                        queueMicrotask(()=>split.active--);
                    }
                    const cookie = 'id='+(sessions.size+1);
                    data = {loginName:JSON.parse(body).loginName,userId:sessions.size+1,roleCode:'customer'};
                    sessions.set(cookie,{...data});
                    res.headers['set-cookie'] = [cookie+'; HttpOnly'];
                } else if (path==='/api/me') {
                    if (split && !split.drained) {
                        assert.equal(headers['X-Expected-User'],String(id));
                        split.profiles.push({id,at:clock});
                    }
                    if (secretError) {
                        req.emit('error',new Error('sample '+user.loginName+' '+headers.Cookie));
                        req.emit('close');
                        return;
                    }
                    data = {userId:split?.wrongIdentity ? 0 : id,loginName:user.loginName};
                    if (slowMiddle && clock-trigger>=58000 && clock-trigger<68000 && id<=2) delay=1100;
                }
                else if (path==='/api/me/addresses') data = [{addressId:17,revision:1}];
                else if (path==='/api/orders') {
                    orders.push({at:clock-trigger, requestId:JSON.parse(body).requestId});
                    data = {orderId:100+orders.length, productId:2000,quantity:1,salePrice:1,
                        orderAmount:1,payStatus:'UNPAID',groupId:duplicate?1:orders.length,...receipt};
                    sendDelay = orderSendDelay;
                    onWrite = ()=>{
                        if (storefront) {
                            notify(id,'orders','catalog');
                            for (let i=2; i<=sessions.size; i++) {
                                if (i===2 && (missFollowup || orders.length===missingMinute)) continue;
                                notify(i,'catalog');
                            }
                            later(()=>notify(1,'catalog'),60); // Must not move the first deadline.
                        } else if (config.streams) notify(id,'orders');
                    };
                } else if (path.endsWith('/pay')) {
                    payments.push(path);
                    if (failPayment) res.statusCode = 503;
                    if (config.streams) notify(id,'orders');
                } else if (path==='/api/me/cart/2000') {
                    user.quantity = (user.quantity||0)+JSON.parse(body).quantity;
                    if (config.streams) {
                        if (!(duplicateCartEvent && id===2 && user.quantity===2))
                            notify(wrongUser && id===2 ? 6 : id,'cart');
                        if (duplicateCartEvent && id===2 && user.quantity===1) notify(id,'cart');
                    }
                } else if (path==='/api/me/cart') {
                    data = [{productId:2000,quantity:resetCart ? 1 : user.quantity}];
                }
                else if (path.startsWith('/products/page?')) {
                    const params = new URL(path,'http://localhost').searchParams;
                    const page = +params.get('page'), start = (page-1)*24;
                    data = {page, pageSize:24, total:ids.length,
                        items:ids.slice(start,start+24).map(productId=>({productId,stockQty:stale ? 1 : 2}))};
                    const categories = params.get('includeCategories')==='true';
                    if (categories) data.categories = [{categoryId:10},{categoryId:20}];
                    if (reread) {
                        const item = data.items.find(p=>p.productId===2000);
                        const sold = shard?.rank===1 ? Number(clock-trigger>=8000) : orders.length;
                        if (item) item.stockQty = itemStock(clock-trigger,(seconds===1800 ? 40 : 20)-sold);
                        if (failBeforeWrite && id===1 && clock-trigger<8000) {
                            req.emit('error',Object.assign(new Error(),{code:'ECONNRESET'}));
                            req.emit('close');
                            return;
                        }
                        if (clock-trigger<8000) sendDelay = firstSendDelay(id);
                        req.on('finish',()=>reads.push({id,at:clock-trigger,categories}));
                        if (id===1 && !user.injected && clock-trigger>=8000) {
                            user.injected = true;
                            notify(id,'catalog');
                            notify(id,'catalog'); // In flight, must cause exactly one more read.
                        }
                        delay = slow ? 1100 : refreshDelay;
                        if (delayStock && id===1) delay=delayStock;
                    }
                } else if (path.startsWith('/products/')) data = {productId:Number(path.split('/')[2])};
                else throw new Error(path);
                const finish = () => {
                    receive(res);
                    if (pageChunks && path.startsWith('/products/page?')) {
                        for (const chunk of pageChunks(data,reread)) res.emit('data',chunk);
                    } else res.emit('data',JSON.stringify(data));
                    res.emit('end');
                    req.emit('close');
                };
                const send = () => {
                    req.emit('finish');
                    onWrite?.();
                    if (delay) later(finish,delay);
                    else finish();
                };
                if (split?.finishDuringRead && path==='/api/me' && !split.drained) {
                    setImmediate(()=>{
                        split.prematureDrain = Boolean(split.drained);
                        send();
                    });
                } else if (sendDelay) later(send,sendDelay);
                else send();
            };
            return req;
        }
    };
    const modules = {'node:http':http, 'node:timers/promises':{setTimeout:sleep},
        'node:perf_hooks':{performance:{now:()=>clock}}, 'node:fs':{readFileSync:()=>JSON.stringify(config)},
        'node:os':{freemem:()=>freeMiB(trigger!==undefined)*1048576}, 'node:crypto':require('node:crypto'),
        './customer_workers.cjs':require('./customer_workers.cjs'),'node:net':require('node:net'),
        'node:path':require('node:path'),'node:events':require('node:events')};
    if (diagnostics) modules['node:fs'].createWriteStream = (file,options)=>{
        diagnostics.file = file;
        diagnostics.options = options;
        const stream = new (require('node:stream').Writable)({write(line,_,done) {
            diagnostics.rows.push(JSON.parse(line));
            done();
        }});
        queueMicrotask(()=>diagnostics.unavailable ? stream.destroy(new Error('private-secret')) : stream.emit('open'));
        return stream;
    };
    if (closeAtBarrier || firstTimeout || split) {
        proc.send = ()=>{};
        proc.env.GOUGO_LOAD_WORKERS = '2';
        modules['node:net'] = require('node:net');
        const worker = {rank:split?.rank??0,config,done:msg=>report(JSON.stringify(msg)),
            async barrier(type,data) {
                if (split) {
                    split[type] = data;
                    if (type==='prepared') {
                        // This shard is complete. Its peer is still registering.
                        clock += 598000;
                        return new Promise(resolve=>{
                            later(resolve,604000);
                            setImmediate(resolve); // Avoid hanging if the driver does no maintenance.
                        });
                    }
                    if (type==='drained') return {};
                    throw new Error('worker-timeout'); // end before SSE
                }
                if (type==='prepared') return {first:true};
                if (type==='subscribed') {
                    sessions.get('id=1').stream.destroy();
                    await Promise.resolve();
                    throw new Error('worker-timeout');
                }
            }};
        modules['./customer_workers.cjs'] = {...require('./customer_workers.cjs'),worker,now:()=>clock};
    }
    if (shard || parts) {
        // Replace just the IPC transport. Exercise both real worker schedules
        // and the coordinator's merging and pass/fail logic without a network.
        proc.env.GOUGO_LOAD_WORKERS = '2';
        const pool = modules['./customer_workers.cjs'];
        if (shard) {
            proc.send = ()=>{};
            proc.once = (_,arm)=>later(()=>{
                arm({changeStart:clock});
                report(JSON.stringify({phase:'change'}));
            },2000);
            const worker = {rank:shard.rank,config,done(msg){shard.result = msg.result;},
                async barrier(type) {
                    if (type==='subscribed') return {begin:shard.begin=clock};
                    if (type==='orders') return {times:[shard.begin+10000]};
                }};
            const recorder = ()=>({flush(){},enter(){},leave(){},
                write(at,initial){shard.starts.push([at,initial]);}});
            modules['./customer_workers.cjs'] = {...pool,worker,recorder,now:()=>clock};
        } else {
            modules['./customer_workers.cjs'] = {...pool,async coordinate({report,write}) {
                report({accounts:20});
                for (const start of parts.flatMap(p=>p.starts).sort((a,b)=>a[0]-b[0])) write(...start);
                return {results:parts.map(p=>p.result),peak:2};
            }};
        }
    }
    const json = observeParse ? {stringify:JSON.stringify,parse(text) {
        const value = JSON.parse(text);
        observeParse(value);
        return value;
    }} : JSON;
    await vm.runInNewContext(script,{require:key=>modules[key],console:{log:report},process:proc,JSON:json,
        Math:Object.assign(Object.create(Math),{random:()=>random}),setTimeout:later,clearTimeout:t=>timers.delete(t)});
    return {reports,reads,connections,summary:reports.at(-1),orders,payments,accounts:sessions.size,
        exitCode:proc.exitCode||0};
}

function targeted(options={}, itemIndex=800) {
    const ids = Array.from({length:1001},(_,i)=>i+1);
    ids.splice(itemIndex,0,2000);
    return scenario({configOverrides:{precise:true,ids},
        catalogData:(_,at)=>({stockIds:[at<8000 ? 801 : 2000]}),...options});
}

test('precise reads keep the first notification timestamp across coalescing and in-flight events',async ()=>{
    const {summary,reads} = await targeted({refreshDelay:40,firstPushTimes:[0,60]});
    assert.deepEqual(reads.map(r=>r.id),[1,1,1,1]);
    assert.deepEqual(summary.precise,{initialRequired:1,followupRequired:1,restockRecipients:20,
        finalStockReaders:1,received:64,skipped:57,
        fallbacks:1,updateMs:{count:4,p50:160,p95:200,p99:200}});
    assert.deepEqual([summary.catalog.events,summary.catalog.covered,summary.catalog.initial,
        summary.catalog.followup,summary.catalog.batches,summary.minutes[0].followup],[7,7,1,1,4,1]);
    assert.deepEqual([summary.push.count,summary.initialRefresh.count,summary.laterRefresh.count,
        summary.restockToStock.count,summary.overall.count],[1,1,3,1,120]);
    assert.equal(summary.passed,true);
});

test('only pure precise batches omit categories, including updates arriving during an unscoped read',async ()=>{
    const {summary,reads} = await targeted();
    assert.deepEqual(reads.map(r=>r.categories),[false,true,false,false]);
    assert.equal(summary.passed,true);
    const fallback = await targeted({pageChunks(data) {
        if (data.categories) delete data.categories;
        return [JSON.stringify(data)];
    }});
    assert.equal(fallback.summary.failures['refresh-invalid-response'],1);
    assert.equal(fallback.summary.passed,false);
});

test('a missing explicit restock notice on a skipped page cannot pass using a full fallback or duplicate',async ()=>{
    const {summary} = await targeted({firstPushTimes:[0,60],catalogData:(id,at)=>
        at>=8000 ? {stockIds:[2000]} : id===2 ? {} : {stockIds:[801]}});
    assert.equal(summary.catalog.initial,1);
    assert.equal(summary.precise.restockRecipients,19);
    assert.equal(summary.passed,false);
});

test('the last item read decides final stock, including a stale tail after an earlier correct read',async ()=>{
    const late = await targeted({itemStock:(at,qty)=>at>=57960 ? 20 : qty});
    assert.equal(late.summary.catalog.followup,1);
    assert.equal(late.summary.precise.finalStockReaders,0);
    assert.equal(late.summary.passed,false);
    const recovered = await targeted({itemStock:(at,qty)=>at<57960 ? 20 : qty});
    assert.equal(recovered.summary.precise.finalStockReaders,1);
    assert.equal(recovered.summary.passed,true);
    for (const seconds of [180,900,1800]) {
        const {summary} = await targeted({seconds});
        assert.equal(summary.precise.finalStockReaders,1);
        assert.equal(summary.passed,true);
    }
});

test('unscoped broadcasts reread every page but cannot establish that filtering worked',async ()=>{
    const {summary,reads} = await targeted({catalogData:()=>({})},24);
    assert.equal(reads.length,42);
    assert.deepEqual([summary.precise?.received,summary.precise?.skipped,summary.precise?.fallbacks],
        [44,0,44]);
    assert.deepEqual([summary.catalog.initial,summary.catalog.followup,summary.minutes[0].followup,
        summary.push.count,summary.initialRefresh.count,summary.laterRefresh.count],[1,1,1,1,1,41]);
    assert.deepEqual(summary.refreshStarts,{all:42,initial:1,later:41});
    assert.equal(summary.passed,false);
});

test('only current pure catalog frames with 1–64 safe positive stock IDs may avoid reading',async ()=>{
    const frames = [{stockIds:[]},{stockIds:null},{stockIds:[0]},{stockIds:[1,2.5]},
        {stockIds:['801']},{stockIds:[2**53]},{stockIds:[801],version:2},{stockIds:Array(65).fill(801)}];
    const {summary,reads} = await targeted({firstPushTimes:[0,60],
        catalogData:(id,at)=>at===0 && frames[id-2] ? frames[id-2] :
            at<8000 ? {stockIds:Array(64).fill(801)} : {stockIds:[2000]}
    });
    assert.deepEqual(reads.filter(r=>r.at<8000).map(r=>r.id),[1,2,3,4,5,6,7,8,9]);
    assert.equal(summary.precise.fallbacks,9); // 8 malformed frames + mixed order/catalog.
    assert.equal(summary.catalog.initial,1);
    assert.equal(summary.passed,true);
});

test('an ambiguous frame counts once and a private topic with stock IDs falls back to a catalog read',async ()=>{
    const {summary,reads} = await targeted({firstPushTimes:[0,60],catalogData:(id,at,topics)=>{
        if (topics.includes('orders')) return {topics:['orders'],stockIds:[2000]};
        if (id===2 && at===0) return {topics:['catalog','catalog'],stockIds:[801]};
        return {stockIds:[at<8000 ? 801 : 2000]};
    }});
    assert.deepEqual([summary.precise.received,summary.precise.fallbacks],[64,2]);
    assert.deepEqual(reads.map(r=>r.id),[1,2,1,1,1]);
    assert.equal(reads[2].at,8120); // Private frame starts the batch, before the duplicate at 8060.
    assert.equal(summary.passed,true);
});

test('a missed, stale or late restock cannot be replaced by another page or later product update',async ()=>{
    for (const fault of [{missFirst:true},{stale:true},{lateInitial:true},
        {catalogData:()=>({stockIds:[2000]})}]) {
        const {summary,exitCode} = await targeted(fault);
        assert.equal(summary.precise?.initialRequired,1);
        assert.equal(summary.catalog.initial,0);
        assert.equal(summary.passed,false);
        assert.equal(exitCode,1);
    }
});

test('a missing product-page reader fails just its minute despite mixed events on the restock page',async ()=>{
    const {summary} = await targeted({seconds:180,missingMinute:2},24);
    assert.deepEqual(summary.minutes.map(m=>[m.followup,m.passed]),[[1,true],[0,false],[1,true]]);
    assert.equal(summary.precise.followupRequired,1);
    assert.equal(summary.catalog.followup,2);
    assert.equal(summary.passed,false);
});

test('a wrong product in an otherwise successful precise response never counts as coverage',async ()=>{
    const {summary} = await targeted({pageChunks(data,reread) {
        if (reread && data.page===2) data.items[0].productId = 1234;
        return [JSON.stringify(data)];
    }},24);
    assert.equal(summary.catalog.followup,0);
    assert.equal(summary.failures['refresh-invalid-response'],1);
    assert.equal(summary.passed,false);
});

test('precise mode requires its entire distinct catalog and both products before registration',async ()=>{
    const ids = Array.from({length:1002},(_,i)=>i+1);
    for (const configOverrides of [{precise:'true'},{precise:true,ids},{precise:true,productId:2},
        {precise:true,ids:[...ids.slice(1),2],productId:2},{precise:true,ids,productId:2,storefront:false}]) {
        const {summary,accounts} = await scenario({configOverrides});
        assert.equal(accounts,0);
        assert.equal(summary.error,'invalid-response');
    }
});

test('default all-user mode ignores stock targeting and adds no precise report',async ()=>{
    const {summary,reads} = await scenario({catalogData:()=>({stockIds:[801]})});
    assert.equal(reads.length,42);
    assert.equal(summary.catalog.initial,20);
    assert.equal(summary.catalog.followup,20);
    assert.equal('precise' in summary,false);
    assert.equal('isolated' in summary,false);
    assert.ok(reads.every(r=>r.categories));
    assert.equal(summary.passed,true);
});

async function isolated({sockets=384,limit=4096,unavailable=false,options={}}={}) {
    const diagnostics = {base:new Set(),refresh:new Set(),rows:[],unavailable};
    const result = await scenario({diagnostics,
        env:{GOUGO_LOAD_SOCKETS:String(sockets),GOUGO_LOAD_LIMIT:String(limit),GOUGO_DIAGNOSTICS:'private-secret'},
        configOverrides:{isolate:true,appHost:'10.0.0.4'},...options});
    return {...result,...diagnostics};
}

test('private isolation keeps distinct socket pools under the configured global budget',async ()=>{
    const {base,refresh,summary,rows,file,options,reports} = await isolated();
    assert.deepEqual([...base].map(p=>p.maxSockets),[128]);
    assert.deepEqual([...refresh].map(p=>p.maxSockets),[256]);
    assert.deepEqual([summary.sockets,summary.limit,summary.passed],[384,4096,true]);
    assert.equal(summary.isolated,true);
    assert.equal(file,join('private-secret','worker-0.jsonl'));
    assert.equal(options.mode,0o600);
    assert.equal(options.flags,'wx');
    assert.equal(rows.find(s=>s.second===2).refresh.queued,3);
    assert.equal(rows.find(s=>s.second===2).refresh.peak,20);
    assert.ok(rows.some(s=>s.base.peak>0));
    assert.doesNotMatch(JSON.stringify([rows,reports]),/private-secret|sample|qa72_|id=|keyword|10\.0\.0\.4/i);
});

test('a saturated refresh budget preserves every base slot, records the drop time and fails the run',async ()=>{
    const {summary,rows,exitCode} = await isolated({limit:8,options:{refreshDelay:600}});
    assert.equal(summary.overall.count,120);
    assert.equal(summary.confirmed,1);
    assert.ok(summary.failures['refresh-dropped']>0);
    const {refresh} = rows.find(s=>s.second===2);
    assert.equal(refresh.peak,6);
    assert.deepEqual(refresh.dropped.refresh,{count:14,firstMs:2120,lastMs:2120});
    assert.equal(summary.passed,false);
    assert.equal(exitCode,1);
});

test('private diagnostics include only the observed stock range on precise item reads',async ()=>{
    const ids = Array.from({length:1001},(_,i)=>i+1);
    ids.splice(800,0,2000);
    const {summary,rows} = await isolated({options:{catalogData:(_,at)=>({stockIds:[at<8000 ? 801 : 2000]}),configOverrides:{
        isolate:true,precise:true,ids,appHost:'10.0.0.4'
    }}});
    assert.deepEqual(rows.find(s=>s.second===2)?.stock,{min:20,max:20});
    assert.equal(summary.precise.followupRequired,1);
    assert.equal(summary.passed,true);
});

test('two isolated workers merge precise hits on separate pages, including a shard without buyers',async ()=>{
    const ids = Array.from({length:1001},(_,i)=>i+1);
    ids.splice(24,0,2000); // The restock is on shard zero, the purchased item on shard one.
    const configOverrides = {isolate:true,precise:true,ids,appHost:'10.0.0.4'};
    const parts = [0,1].map(rank=>({rank,starts:[]}));
    for (const shard of parts) {
        const {base,refresh,file} = await isolated({options:{shard,configOverrides,
            catalogData:(_,at)=>({stockIds:[at<8000 ? 801 : 2000]})}});
        assert.deepEqual([...base].map(p=>p.maxSockets),[64]);
        assert.deepEqual([...refresh].map(p=>p.maxSockets),[128]);
        assert.equal(file,join('private-secret','worker-'+shard.rank+'.jsonl'));
    }
    assert.deepEqual(parts.map(p=>[p.result.catalog.initial,p.result.catalog.followup]),[[1,0],[0,1]]);
    const {summary} = await isolated({options:{configOverrides,parts}});
    assert.equal(summary.passed,true);
    assert.deepEqual([summary.workers,summary.overall.count,summary.catalog.initial,summary.minutes[0].followup],
        [2,120,1,1]);
    assert.deepEqual([summary.precise.initialRequired,summary.precise.followupRequired,
        summary.precise.received,summary.precise.fallbacks],[1,1,47,1]);
    assert.equal(summary.precise.updateMs.count,summary.refresh.count);
    assert.equal(summary.isolated,true);
    assert.deepEqual([summary.precise.restockRecipients,summary.precise.finalStockReaders],[20,1]);
});

test('bad isolation settings and unavailable private logs stop before account creation',async ()=>{
    for (const options of [{unavailable:true},{sockets:2},{limit:3},
        {options:{configOverrides:{isolate:true}}},{options:{configOverrides:{isolate:'false'}}}]) {
        const {accounts,summary} = await isolated(options);
        assert.equal(accounts,0);
        assert.equal(summary.passed,false);
        assert.doesNotMatch(JSON.stringify(summary),/private-secret/);
    }
});

async function splitWorker(options={},overrides={}) {
    const split = {rank:1,active:0,peak:0,profiles:[],...options};
    const result = await scenario({seconds:1800,stale:true,split,
        env:{GOUGO_SPLIT_SETUP:'1',GOUGO_WARM_READS:'1'},
        configOverrides:{appHost:'10.0.0.4'},...overrides});
    return {...result,...split};
}

test('an early split shard keeps every idle identity alive at a bounded rate until its peer finishes',async ()=>{
    for (const rank of [0,1]) {
        const {profiles,peak,drained,warmed,accounts} = await splitWorker({rank});
        assert.equal(peak,3);
        assert.equal(accounts,10);
        assert.equal(profiles.length,20);
        assert.ok(profiles[0].at>=600000 && profiles[0].at<602000);
        for (let i=1;i<profiles.length;i++) assert.ok(profiles[i].at-profiles[i-1].at>=84);
        for (let id=1;id<=10;id++) {
            const pair = profiles.filter(p=>p.id===id);
            assert.equal(pair.length,2);
            assert.ok(pair[1].at-pair[0].at>=600000);
        }
        assert.equal(drained.keepAliveProfiles,20);
        assert.deepEqual([warmed.warmProfiles,warmed.warmPages],[10,10]);
    }
});

test('split profile checks fail closed on a mismatched identity before warm reads',async ()=>{
    const {profiles,summary,drained,warmed} = await splitWorker({wrongIdentity:true});
    assert.equal(profiles.length,1);
    assert.equal(summary.error,'invalid-response');
    assert.equal(drained,undefined);
    assert.equal(warmed,undefined);
});

test('split registration finishing during a profile read waits for its response',async ()=>{
    const {prematureDrain,drained,warmed} = await splitWorker({finishDuringRead:true});
    assert.equal(prematureDrain,false);
    assert.equal(drained.keepAliveProfiles,1);
    assert.equal(warmed.warmProfiles,10);
});

test('split setup rejects loopback and non-storefront runs before any registration',async ()=>{
    for (const overrides of [{configOverrides:{}},{storefront:false,env:{GOUGO_SPLIT_SETUP:'1'}},
        {env:{GOUGO_SPLIT_SETUP:'yes'}}]) {
        const {accounts,summary} = await splitWorker({},overrides);
        assert.equal(accounts,0);
        assert.equal(summary.error,'invalid-response');
    }
});

test('identical public pages reuse parsing while every HTTP response and stock check still counts',async ()=>{
    let pages=0, refreshes=0, profiles=0;
    const {reads,summary} = await scenario({
        pageChunks(data) {
            const text = JSON.stringify(data);
            return [text.slice(0,24),text.slice(24)];
        },
        observeParse(data) {
            if (data?.items) data.categories ? refreshes++ : pages++;
            if (data?.loginName && !data.roleCode) profiles++;
        }
    });
    assert.equal(summary.passed,true);
    assert.deepEqual([summary.overall.count,reads.length,summary.refresh.count,summary.catalog.stockChecks],
        [120,42,42,4]);
    assert.deepEqual([pages,refreshes,profiles],[20,20,40]);
});

test('a same-length change or broken JSON after a valid page is checked through the last chunk',async ()=>{
    for (const [before,after,error] of [
        ['"productId":801,"stockQty":2','"productId":801,"stockQty":1','invalid-response'],
        ['"productId":801','"productId":802','invalid-response'],
        ['"categoryId":20','"categoryId":21','invalid-response'],
        [']}',']!','invalid-json']
    ]) {
        let responses = 0;
        const {reads,summary,exitCode} = await scenario({pageChunks(data) {
            const text = JSON.stringify(data);
            if (!data.categories || data.page!==34 || ++responses!==2) return [text];
            const changed = text.replace(before,after);
            return [changed.slice(0,100),changed.slice(100)];
        }});
        assert.equal(responses,4);
        assert.equal(reads.length,42);
        assert.equal(summary.failures['refresh-'+error],1);
        assert.equal(summary.passed,false);
        assert.equal(exitCode,1);
    }
});

test('oversized public pages remain parseable but are never retained for reuse',async ()=>{
    let largeParses = 0;
    const {summary} = await scenario({
        pageChunks(data) {
            if (data.categories && data.page===34) data.padding = 'x'.repeat(128*1024);
            return [JSON.stringify(data)];
        },
        observeParse(data) { if (data?.padding) largeParses++; }
    });
    assert.equal(summary.passed,true);
    assert.equal(largeParses,4);
});

test('a broadcast received during first-order socket queueing is not a follow-up',async ()=>{
    const {summary} = await scenario({orderSendDelay:80,beforeOrderPush:8040,missFollowup:true});
    assert.equal(summary.catalog.followup,19);
    assert.equal(summary.passed,false);
});

test('final summary exposes actual global load settings',async ()=>{
    for (const [env,expected] of [[{},[1,192,384]],[{GOUGO_LOAD_SOCKETS:'201',GOUGO_LOAD_LIMIT:'500'},[1,201,500]]]) {
        const {summary} = await scenario({env});
        assert.deepEqual([summary.workers,summary.sockets,summary.limit],expected);
    }
});

test('memory guard records the failed sample even before the timed window',async () => {
    const {exitCode,summary} = await scenario({freeMiB:()=>319});
    assert.equal(exitCode,1);
    assert.deepEqual(summary,{error:'free-memory-under-320-MiB',accounts:20,passed:false,
        minFree:319,elapsed_seconds:null});
});

test('memory guard accepts 320 MiB and reports the first lower sample at its measured time',async () => {
    const {exitCode,summary} = await scenario({freeMiB:triggered=>triggered ? 273 : 320});
    assert.equal(exitCode,1);
    assert.deepEqual(summary,{error:'free-memory-under-320-MiB',accounts:20,passed:false,
        minFree:273,elapsed_seconds:2.5});
});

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

test('first handshake failure is classified once, never retried and never includes response details',async ()=>{
    for (const [fault,expected] of [[401,'HTTP-401'],[503,'HTTP-503'],['content-type','content-type'],
        ['before','closed-before-ready'],['after','closed-after-ready'],
        [{code:'ECONNRESET'},'ECONNRESET'],[{code:'EMFILE'},'EMFILE'],
        [{code:'private-secret'},'socket-error']]) {
        const {reports,summary,exitCode,connections} = await scenario({streamFaults:[null,null,fault]});
        assert.equal(summary.error,'sse-'+expected);
        assert.equal(summary.readyScope,'all');
        assert.equal(summary.expected,20);
        assert.equal(summary.attempted,connections.length);
        assert.equal(summary.disconnected,1);
        assert.equal(summary.ready,summary.attempted-(fault==='after' ? 0 : 1));
        assert.equal(new Set(connections.map(c=>c.headers.Cookie)).size,connections.length);
        assert.equal(exitCode,1);
        assert.equal(summary.passed,false);
        assert.ok(!reports.some(r=>r.phase==='change'));
        assert.doesNotMatch(JSON.stringify(reports),/private-secret|sample|qa72_|id=|keyword/i);
    }
});

test('handshake failure in an early batch is not overwritten by a generic next-batch failure',async ()=>{
    const {summary,connections} = await scenario({configOverrides:{users:200,rps:20},
        streamFaults:[{code:'EADDRNOTAVAIL'},{code:'ECONNRESET'}]});
    assert.equal(summary.error,'sse-EADDRNOTAVAIL');
    assert.equal(summary.attempted,100);
    assert.equal(connections.length,100);
    assert.equal(summary.ready,98);
    assert.equal(summary.disconnected,2);
    assert.equal(summary.expected,200);
});

test('a ready shard dropping while awaiting other shards reports the close before the barrier timeout',async ()=>{
    const {summary} = await scenario({closeAtBarrier:true});
    assert.equal(summary.error,'sse-closed-after-ready');
    assert.deepEqual([summary.readyScope,summary.ready,summary.expected,summary.disconnected],['worker',10,10,1]);
});

test('a missing first ready times out before opening any other session',async ()=>{
    const {summary,connections,exitCode} = await scenario({firstTimeout:true,readyName:'ready-later'});
    assert.equal(exitCode,1);
    assert.equal(summary.error,'sse-ready-timeout');
    assert.deepEqual([summary.readyScope,summary.attempted,summary.ready,summary.expected],['worker',1,0,10]);
    assert.equal(connections.length,1);
});

test('event names must match exactly, even when a suffix or comment contains a familiar name',async () => {
    const handshake = await scenario({readyName:'ready-later'});
    assert.equal(handshake.reports.find(r=>r.ready!==undefined).ready,0);
    assert.equal(handshake.summary.error,'sse-ready-timeout');
    assert.equal(handshake.summary.attempted,20);
    assert.equal(handshake.summary.passed,false);
    for (const changeName of ['changed','other\n:event:change']) {
        const {summary,reads} = await scenario({changeName});
        assert.equal(reads.length,0);
        assert.equal(summary.passed,false);
    }
    assert.equal((await scenario({readyName:' ready',changeName:' change'})).summary.passed,true);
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

test('three complete minutes reuse sessions and issue distinct orders on the original cadence',async () => {
    const {reports,accounts,connections,orders,payments,summary,exitCode} =
        await scenario({seconds:180,refreshDelay:40});
    assert.equal(accounts,20);
    assert.equal(connections.length,20);
    assert.equal(reports.filter(r=>r.phase==='change').length,1);
    assert.deepEqual(orders.map(o=>o.at),[8000,68000,128000]);
    assert.equal(new Set(orders.map(o=>o.requestId)).size,3);
    assert.deepEqual(payments,['/api/me/groups/1/pay','/api/me/groups/2/pay','/api/me/groups/3/pay']);
    assert.equal(reports.find(r=>r.notifications)?.notifications,18);
    assert.equal(summary.planned,360);
    assert.equal(summary.overall.count,360);
    assert.equal(summary.confirmed,3);
    assert.equal(summary.catalog.tailDue,1);
    assert.equal(summary.catalog.tail,1);
    assert.equal(summary.catalog.pending,0);
    assert.equal(summary.refresh.count,83);
    assert.deepEqual(summary.minutes.map(m=>[m.minute,m.base.count,m.refresh.count,m.confirmed,m.added,
        m.notifications,m.followup]),[[1,120,41,1,4,6,20],[2,120,21,1,4,6,20],[3,120,21,1,4,6,20]]);
    for (const {base,refresh} of summary.minutes)
        assert.deepEqual([base.p95,base.p99,refresh.p95,refresh.p99],[20,20,40,40]);
    assert.ok(summary.elapsed_seconds>180);
    assert.equal(summary.passed,true);
    assert.equal(exitCode,0);
});

for (const [seconds,repeats,lastOrder,reads] of [[900,15,848000,323],[1800,30,1748000,623]]) {
    test(repeats+' minutes reuse every session and reconcile the final tail and every minute',async () => {
        const {reports,accounts,connections,orders,payments,summary,exitCode} =
            await scenario({seconds,refreshDelay:40});
        assert.equal(accounts,20);
        assert.equal(connections.length,20);
        assert.equal(reports.filter(r=>r.phase==='change').length,1);
        assert.equal(reports.find(r=>r.notifications)?.notifications,6*repeats);
        assert.equal(orders.at(-1).at,lastOrder);
        assert.equal(new Set(orders.map(o=>o.requestId)).size,repeats);
        assert.equal(payments.length,repeats);
        assert.equal(summary.receiptProofs.length,repeats);
        assert.equal(summary.overall.count,120*repeats);
        assert.equal(summary.minutes.length,repeats);
        for (const m of summary.minutes) {
            assert.deepEqual([m.base.count,m.confirmed,m.added,m.notifications,m.followup],[120,1,4,6,20]);
            assert.equal(m.refresh.count,m.batches);
            assert.equal(m.passed,true);
        }
        assert.equal(summary.catalog.tailDue,1);
        assert.equal(summary.catalog.tail,1);
        assert.equal(summary.catalog.pending,0);
        assert.deepEqual(summary.refreshStarts,{all:reads,initial:20,later:reads-20});
        assert.equal(summary.refresh.count,reads);
        assert.equal(summary.passed,true);
        assert.equal(exitCode,0);
    });

    test('one missing order broadcast in minute '+(repeats-1)+' fails the long run',async () => {
        const missingMinute = repeats-1;
        const {summary,exitCode} = await scenario({seconds,missingMinute});
        assert.equal(summary.overall.count,120*repeats);
        assert.deepEqual(summary.minutes.filter(m=>!m.passed).map(m=>m.minute),[missingMinute]);
        assert.equal(summary.minutes[missingMinute-1].followup,19);
        assert.equal(summary.failures['minute-'+missingMinute+'-target'],1);
        assert.equal(summary.passed,false);
        assert.equal(exitCode,1);
    });
}

test('default and explicit candidate timers use 120–599 ms, legacy still reaches 2919 ms',async () => {
    for (const [stagger,at] of [[undefined,600],['candidate',600],['legacy',2920]]) {
        const {reads,summary} = await scenario({random:0.99999,refreshDelay:40,configOverrides:{stagger}});
        assert.equal(reads[0].at,at);
        assert.equal(reads.find(r=>r.at>=8000).at,8000+at);
        assert.equal(summary.initialRefresh.p95,41); // 1 ms timer slippage plus 40 ms response
        assert.equal(summary.stagger,stagger||'candidate');
        assert.equal(summary.passed,true);
    }
});

test('only verified stock pages enter the stock subset, staggering counts only for end to end',async () => {
    const {summary} = await scenario({delayStock:200});
    assert.equal(summary.passed,true);
    assert.equal(summary.restockToRead.count,20);
    assert.equal(summary.restockToStock.count,1);
    assert.equal(summary.restockToRead.p95,summary.initialRefresh.p95+120);
    assert.equal(summary.restockToRead.p99,summary.initialRefresh.p99+120);
    assert.equal(summary.restockToStock.p95,summary.restockToRead.p99);
    assert.equal(summary.restockToStock.p99,summary.restockToRead.p99);
    assert.ok(summary.restockToStock.p95>summary.restockToRead.p95);
    assert.ok(summary.catalog.stockChecks>1);
});

test('first refresh includes timer slippage and pool queue before the actual write',async () => {
    // The duplicate push cannot move the first timestamp or the timer due at 222 ms.
    // The timer fires at 240 ms. HTTP writes at 320 ms.
    const {summary,reads} = await scenario({firstPushTimes:[100,160],random:0.001,firstSendDelay:()=>80,
        refreshDelay:40,delayStock:200,configOverrides:{stagger:'legacy'}});
    assert.equal(reads[0].at,320);
    assert.deepEqual(summary.push,{count:20,p50:100,p95:100,p99:100});
    assert.deepEqual(summary.pushToStart,{count:20,p50:220,p95:220,p99:220});
    assert.deepEqual(summary.startToRead,{count:20,p50:40,p95:40,p99:200});
    assert.deepEqual(summary.restockToRead,{count:20,p50:360,p95:360,p99:520});
    assert.deepEqual(summary.restockToStock,{count:1,p50:520,p95:520,p99:520});
    assert.deepEqual(summary.initialRefresh,{count:20,p50:138,p95:138,p99:298});
    assert.equal(summary.passed,true);
});

test('one-second peak slides over actual HTTP writes, excluding the exact left boundary',async () => {
    // Writes at 960, 1040 and 1960 ms. Fixed seconds give 13; an inclusive left edge gives 20.
    const {summary} = await scenario({firstSendDelay:id=>id<=7 ? 840 : id<=16 ? 920 : 1840});
    assert.deepEqual(summary.refreshPeak1s,{all:21,initial:16,later:21});
    assert.deepEqual(summary.refreshStarts,{all:42,initial:20,later:22});
    assert.equal(summary.passed,false); // Existing due-to-response limit still includes queueing.
});

test('failed content checks count as writes but never as successful first reads',async () => {
    const {summary} = await scenario({stale:true});
    assert.deepEqual(summary.refreshStarts,{all:42,initial:20,later:22});
    assert.equal(summary.pushToStart.count,20);
    assert.equal(summary.startToRead.count,19);
    assert.equal(summary.restockToRead.count,19);
    assert.equal(summary.restockToStock.count,0);
    assert.equal(summary.passed,false);
});

test('a request aborted before its first write cannot inflate start counts or the initial peak',async () => {
    const {summary} = await scenario({failBeforeWrite:true});
    assert.equal(summary.catalog.batches,42);
    assert.equal(summary.failures['refresh-ECONNRESET'],1);
    assert.deepEqual(summary.refreshStarts,{all:41,initial:19,later:22});
    assert.equal(summary.refreshPeak1s.initial,19);
    assert.equal(summary.pushToStart.count,19);
    assert.equal(summary.passed,false);
});

test('late first read still contributes to end to end latency but misses the initial gate',async () => {
    const {summary} = await scenario({lateInitial:true});
    assert.equal(summary.passed,false);
    assert.equal(summary.catalog.initial,19);
    assert.equal(summary.restockToRead.count,20);
    assert.equal(summary.restockToStock.p99,8100);
    assert.equal(summary.pushToStart.p99,120);
    assert.deepEqual(summary.refreshPeak1s,{all:21,initial:19,later:20});
});

test('a failed payment is never replayed after a later order error',async () => {
    const {payments,summary} = await scenario({seconds:180,duplicate:true,failPayment:true});
    assert.equal(summary.passed,false);
    assert.deepEqual(payments,['/api/me/groups/1/pay']);
    assert.equal(summary.failures['pay-HTTP-503'],1);
});

test('reject an incomplete or incorrect receipt before payment, including repeated order IDs',async () => {
    for (const receipt of [{orderId:0},{orderId:undefined},{orderId:'1'},{quantity:2},{salePrice:0.5}]) {
        const {summary,payments} = await scenario({receipt});
        assert.equal(summary.passed,false);
        assert.equal(payments.length,0);
    }
    const {summary,payments} = await scenario({seconds:180,receipt:{orderId:100}});
    assert.equal(summary.passed,false);
    assert.equal(payments.length,1);
});

test('reconcile every receipt against its request, buyer, order and group without printing identifiers',async () => {
    const {orders,reports,summary} = await scenario({seconds:180});
    assert.equal(summary.receiptProofs?.length,3);
    for (const {requestId} of orders) assert.ok(!JSON.stringify(reports).includes(requestId));
    const result = spawnSync('python',['-B','-c',`
import capacity, json, sys
from types import SimpleNamespace
proofs, rows = json.load(sys.stdin)
def verify(records, matched):
    def sql(args, statement):
        if 'stock_qty' in statement:
            return '17 3 4 0'+chr(10)+'3 3 3'
        return chr(10).join(' '.join(row) for row in reversed(records))
    capacity.sql = sql
    report = capacity.reconcile(SimpleNamespace(users=20,seconds=180),2000,proofs)
    assert report['reconciled']==matched and report['receipts_match']==matched
    assert rows[0][0] not in json.dumps(report)
verify(rows,True)
for col in range(4):
    changed = [row[:] for row in rows]
    changed[0][col] = '9999'
    verify(changed,False)
verify(rows[:-1],False)
verify(rows[:2]+[rows[0]],False)
`],{cwd:__dirname,encoding:'utf8',input:JSON.stringify([summary.receiptProofs,
        orders.map(({requestId},i)=>[requestId,'1',String(101+i),String(1+i)])])});
    assert.equal(result.status,0,result.stderr);
});

for (const fault of ['duplicate','resetCart','missingMinute','duplicateCartEvent','secretError']) {
    test('three-minute run detects '+fault+' without exposing user or keyword',async () => {
        const {reports,summary,exitCode,payments} = await scenario({seconds:180,[fault]:fault==='missingMinute'?2:true});
        assert.equal(summary.planned,360);
        assert.equal(summary.passed,false);
        assert.equal(exitCode,1);
        if (fault==='duplicate') assert.equal(payments.length,1);
        if (fault==='resetCart') assert.equal(summary.failures['cart-invalid-response'],8);
        if (fault==='missingMinute') assert.equal(summary.minutes[1].followup,19);
        if (fault==='duplicateCartEvent') assert.equal(reports.find(r=>r.notifications).notifications,18);
        assert.doesNotMatch(JSON.stringify(reports),/sample|qa72_|id=|keyword/i);
    });
}

test('invalid customer loads fail before creating accounts',async () => {
    for (const configOverrides of [{seconds:0},{seconds:120},{seconds:181},{seconds:180,storefront:false},
        {seconds:900,storefront:false},{seconds:900,streams:false},{seconds:901},{stagger:'invalid'},
        {seconds:1800,storefront:false},{seconds:1800,streams:false},{seconds:1799},{seconds:1801},
        {streams:false},{rps:3},{users:0},{users:21},{users:10020},{port:8080},{triggerId:2000},
        {productId:-1},{ids:[801]},{categoryIds:null},{storefront:'false'}]) {
        const {summary,exitCode,accounts} = await scenario({configOverrides});
        assert.equal(accounts,0,JSON.stringify(configOverrides));
        assert.equal(summary.passed,false);
        assert.equal(exitCode,1);
    }
});

test('customer load without streams keeps the default minute',async () => {
    const {summary,connections} = await scenario({storefront:false,configOverrides:{streams:false,seconds:undefined}});
    assert.equal(summary.passed,true);
    assert.equal(summary.overall.count,120);
    assert.equal(connections.length,0);
});

test('a slow minute fails even if diluted in overall percentiles',async () => {
    const {summary} = await scenario({seconds:180,slowMiddle:true});
    assert.equal(summary.overall.count,360);
    assert.ok(summary.overall.p99<=1000);
    assert.ok(summary.minutes[1].base.p99>1000);
    assert.equal(summary.passed,false);
});

test('capacity CLI limits long runs and stagger selection to storefront and redacts keywords',() => {
    const result = spawnSync('python',['-B','-c',`
import capacity, contextlib, io, json, sys
@contextlib.contextmanager
def fixture(args, size):
    print(json.dumps(dict(visible=size, inserted=size+3, image_storage_bytes=10, keyword='secret')))
    yield 'secret'
capacity.fixture = fixture
capacity.sql = lambda *a: '33060'
capacity.run = lambda args, tag: print(json.dumps(dict(seconds=args.seconds,stagger=args.stagger))) or True
base = ['capacity.py','--isolated-test-db','--client-config','capacity.py','--mysql','unused',
        '--port','18121','--customers']
storefront = ['--streams','--storefront']
for flags, expected in [([],60),(['--streams'],60),
    (storefront+['--seconds','180'],180),(['--seconds','180'],None),
    (storefront+['--seconds','900'],900),(['--streams','--seconds','900'],None),
    (storefront+['--seconds','1800'],1800),(['--streams','--seconds','1800'],None),
    (storefront+['--seconds','1799'],None),(storefront+['--seconds','1801'],None),
    (storefront+['--seconds','120'],None),(storefront+['--seconds','901'],None),
    (storefront+['--stagger','legacy'],60),(storefront+['--stagger','candidate'],60),
    (storefront+['--stagger','unknown'],None),(['--stagger','candidate'],None)]:
    sys.argv = base+flags
    with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
        try:
            capacity.main()
        except SystemExit as error:
            assert expected is None and error.code==2, flags
        else:
            report = json.loads(out.getvalue().splitlines()[-1])
            assert expected and report['seconds']==expected
            if '--storefront' in flags:
                assert report['stagger']==('legacy' if 'legacy' in flags else 'candidate')
            assert 'secret' not in out.getvalue() and 'keyword' not in out.getvalue()
`],{cwd:__dirname,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
});

test('matching keyword alone cannot authorize writes to another HTTP instance',() => {
    const result = spawnSync('python',['-B','-c',`
import capacity
from types import SimpleNamespace
args = SimpleNamespace(port=18121,customers=True)
tag='qa71abcdef012345'
capacity.sql = lambda *a: chr(10).join(str(i) for i in range(1,1001))
class StoreAttempt(Exception): pass
def register(port):
    raise StoreAttempt
capacity.store = register
for offset in [1,0]:
    capacity.fetch = lambda *a: ([dict(productId=i+offset,productName=tag+' item')
                                 for i in range(1,1001)],)
    try:
        capacity.run(args,tag)
    except StoreAttempt:
        assert offset==0, 'registration attempted on a different set of product IDs'
    except ValueError:
        assert offset==1
    else:
        raise AssertionError('expected a preflight rejection or registration')
`],{cwd:__dirname,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
});

test('reconciliation catches per-buyer or per-cart mismatches even with balanced totals',() => {
    const result = spawnSync('python',['-B','-c',`
import capacity, hashlib
from types import SimpleNamespace
def verify(seconds, inventory, buyers, expected, ok):
    receipts = [f'uuid{i} {i%500+1} {i} {i}' for i in range(1,expected[1]+1)]
    proofs = [hashlib.sha256(r.replace(' ',':').encode()).hexdigest() for r in receipts]
    capacity.sql = lambda args, stmt: chr(10).join([inventory]+buyers if 'stock_qty' in stmt else receipts)
    report = capacity.reconcile(SimpleNamespace(users=10000,seconds=seconds),2000,proofs)
    assert report['expected']==expected and report['actual']==expected
    assert report['reconciled']==ok
verify(60,'9500 500 2000 0',['1 1 1']*500,[500,500,500,9500,2000],True)
expected=[500,1500,1500,8500,2000]
verify(180,'8500 1500 2000 0',['3 3 3']*500,expected,True)
verify(180,'8500 1500 2000 0',['3 3 3']*498+['2 2 2','4 4 4'],expected,False)
verify(180,'8500 1500 2000 1',['3 3 3']*500,expected,False)
verify(180,'8500 1501 2000 0',['3 3 3']*500,expected,False)
verify(900,'2500 7500 2000 0',['15 15 15']*500,[500,7500,7500,2500,2000],True)
expected=[500,15000,15000,5000,2000]
verify(1800,'5000 15000 2000 0',['30 30 30']*500,expected,True)
verify(1800,'5000 15000 2000 1',['30 30 30']*500,expected,False)
verify(1800,'5000 15000 2000 0',['30 30 30']*498+['29 29 29','31 31 31'],expected,False)
`],{cwd:__dirname,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
});
