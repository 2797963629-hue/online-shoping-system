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
    configOverrides={}}={}) {
    const ids = Array.from({length:1001}, (_,i)=>i+1);
    const config = {port:18121, users:20, rps:2, seconds, productId:2000, keyword:'sample', ids,
        streams:true, storefront, categoryIds:[10,20], triggerId:801,...configOverrides};
    const reports = [], connections = [], sessions = new Map(), timers = new Set(), reads = [];
    const orders = [], payments = [], proc = {};
    let clock = 0, trigger;
    function later(fn, delay) {
        const timer = {fn, due:clock+delay};
        timers.add(timer);
        return timer;
    }
    async function sleep(ms) {
        clock += Math.max(ms,20);
        assert.ok(clock<210000, 'driver did not drain');
        for (const t of timers) if (clock>=t.due) { timers.delete(t); t.fn(); }
    }
    function notify(id,...topics) {
        const stream = sessions.get('id='+id).stream;
        stream.emit('data','event:'+changeName+'\ndata:{"top');
        stream.emit('data','ics":'+JSON.stringify(topics)+'}\n\n');
    }
    function report(line) {
        const event = JSON.parse(line);
        reports.push(event);
        if (event.phase==='change') {
            trigger = clock;
            for (let i=1; i<=20; i++) if (!((missFirst || lateInitial) && i===1)) notify(i,'catalog');
            if (lateInitial) later(()=>notify(1,'catalog'),7980);
            if (missFollowup) later(()=>notify(2,'catalog'),7960);
            later(()=>notify(1,'catalog'),57960); // The read runs AFTER second 60.
            if (seconds===180) later(()=>notify(1,'catalog'),177960);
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
            res.emit('data','event:'+readyName+'\ndata:{}\n\n:keepalive\n\n');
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
                } else if (path==='/api/me') {
                    if (secretError) {
                        req.emit('error',new Error('sample '+user.loginName+' '+headers.Cookie));
                        req.emit('close');
                        return;
                    }
                    data = {userId:id,loginName:user.loginName};
                    if (slowMiddle && clock-trigger>=58000 && clock-trigger<68000 && id<=2) delay=1100;
                }
                else if (path==='/api/me/addresses') data = [{addressId:17,revision:1}];
                else if (path==='/api/orders') {
                    orders.push({at:clock-trigger, requestId:JSON.parse(body).requestId});
                    data = {orderId:100+orders.length, productId:2000,quantity:1,salePrice:1,
                        orderAmount:1,payStatus:'UNPAID',groupId:duplicate?1:orders.length,...receipt};
                    if (storefront) {
                        notify(id,'orders','catalog');
                        for (let i=2; i<=20; i++) {
                            if (i===2 && (missFollowup || (missingMinute && orders.length===2))) continue;
                            notify(i,'catalog');
                        }
                        later(()=>notify(1,'catalog'),60); // Must not move the first deadline.
                    } else if (config.streams) notify(id,'orders');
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
                        delay = slow ? 1100 : refreshDelay;
                        if (delayStock && id===1) delay=delayStock;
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
    await vm.runInNewContext(script,{require:key=>modules[key],console:{log:report},process:proc,
        Math:Object.assign(Object.create(Math),{random:()=>0}),setTimeout:later,clearTimeout:t=>timers.delete(t)});
    return {reports,reads,connections,summary:reports.at(-1),orders,payments,accounts:sessions.size,
        exitCode:proc.exitCode||0};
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

test('event names must match exactly, even when a suffix or comment contains a familiar name',async () => {
    const handshake = await scenario({readyName:'ready-later'});
    assert.equal(handshake.reports.find(r=>r.ready!==undefined).ready,0);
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

test('late first read still contributes to end to end latency but misses the initial gate',async () => {
    const {summary} = await scenario({lateInitial:true});
    assert.equal(summary.passed,false);
    assert.equal(summary.catalog.initial,19);
    assert.equal(summary.restockToRead.count,20);
    assert.equal(summary.restockToStock.p99,8100);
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
        const {reports,summary,exitCode,payments} = await scenario({seconds:180,[fault]:true});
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

test('capacity CLI guards the 180s option and keeps fixture keywords out of JSON',() => {
    const result = spawnSync('python',['-B','-c',`
import capacity, contextlib, io, json, sys
@contextlib.contextmanager
def fixture(args, size):
    print(json.dumps(dict(visible=size, inserted=size+3, image_storage_bytes=10, keyword='secret')))
    yield 'secret'
capacity.fixture = fixture
capacity.sql = lambda *a: '33060'
capacity.run = lambda args, tag: print(json.dumps(dict(seconds=args.seconds))) or True
base = ['capacity.py','--isolated-test-db','--client-config','capacity.py','--mysql','unused',
        '--port','18121','--customers']
for flags, expected in [([],60),(['--streams'],60),
    (['--streams','--storefront','--seconds','180'],180),(['--seconds','180'],None),
    (['--streams','--storefront','--seconds','120'],None)]:
    sys.argv = base+flags
    with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()):
        try:
            capacity.main()
        except SystemExit as error:
            assert expected is None and error.code==2, flags
        else:
            assert expected and json.loads(out.getvalue().splitlines()[-1])['seconds']==expected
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
`],{cwd:__dirname,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
});
