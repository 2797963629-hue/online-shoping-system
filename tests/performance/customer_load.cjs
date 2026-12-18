// Run only via capacity.py --customers against its disposable loopback instance.
// Prepare distinct accounts using the unmodified registration / session flow.
'use strict';
const http = require('node:http');
const {createHash,randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {setTimeout:sleep} = require('node:timers/promises');
function readConfig() {
    try { return JSON.parse(require('node:fs').readFileSync(0,'utf8')) || {}; }
    catch { return {}; } // Do not echo a malformed input, which can include the fixture keyword.
}
const {port, users, productId, keyword, ids, rps, seconds=60, streams, storefront, categoryIds, triggerId} =
    readConfig();
const agent = new http.Agent({keepAlive:true,maxSockets:192,maxFreeSockets:96});
const report = obj => console.log(JSON.stringify(obj));
const now = () => performance.now();
const members = [], groups = new Set(), orderIds = new Set(), receiptProofs = [];
const subscriptions = new http.Agent({keepAlive:true,maxSockets:users,maxFreeSockets:1});
const freeMiB = () => Math.floor(require('node:os').freemem()/1048576);
let ready = 0, pulse = 0, disconnected = 0, notifications = 0, minFree = Infinity;
let begin, changeStart, orderMinute, deadline;
const catalog = {events:0, covered:0, initial:0, followup:0, batches:0, pending:0, tail:0, tailDue:0,
    stockChecks:0};
const pushes = [], firstReads = [], laterReads = [], restockToRead = [], restockToStock = [];
const minutes = [];

function resources() {
    minFree = Math.min(minFree, freeMiB());
    if (minFree<320) throw new Error('free-memory-under-320-MiB');
}

function subscribe(member) {
    let closed = false, opened = false, heartbeat = false, tail = '';
    const close = () => { if (!closed) disconnected++; closed = true; };
    member.orders = member.cart = 0;
    const path = storefront ? '/api/events?scope=storefront&expectedUserId='+member.id :
        '/api/events?scope=customer';
    const headers = {Cookie:member.cookie};
    if (!storefront) headers['X-Expected-User'] = String(member.id);
    const req = http.get({host:'127.0.0.1', port, agent:subscriptions, path, headers},res=>{
        if (res.statusCode!==200 || !res.headers['content-type']?.includes('text/event-stream'))
            return req.destroy();
        res.setEncoding('utf8');
        res.on('close',close);
        res.on('error',close);
        res.on('data',chunk=>{
            const records = (tail+chunk).split(/\r?\n\r?\n/);
            tail = records.pop();
            for (const record of records) {
                let event, data = '';
                for (const line of record.split(/\r?\n/)) {
                    if (line.startsWith('event:')) event = line.slice(line[6]===' ' ? 7 : 6);
                    else if (line.startsWith('data:')) data += line.slice(5)+'\n';
                    else if (!heartbeat && (line===':keepalive' || line===': keepalive')) {
                        heartbeat=true;
                        pulse++;
                    }
                }
                if (!opened && event==='ready') { opened=true; ready++; }
                if (event!=='change') continue;
                try {
                    const {topics} = JSON.parse(data);
                    check(opened && Array.isArray(topics) && topics.length>0);
                    for (const topic of topics) {
                        if (topic==='catalog' && storefront) {
                            check(changeStart!==undefined);
                            onCatalog(member);
                        } else {
                            check(topic==='cart' || topic==='orders');
                            member[topic]++;
                            notifications++;
                            // Match a private event to the operation that caused it, even if
                            // the response comes in just after the next minute starts.
                            if (member.waiting?.topic===topic) {
                                member.waiting.minute.notifications++;
                                member.waiting = null;
                            } else fail('stream','unexpected-private');
                        }
                    }
                } catch { fail('stream','invalid-event'); }
            }
        });
    });
    req.on('error',close);
    req.on('close',close);
}

async function subscribeAll() {
    for (let i=0; i<users; i+=100) {
        resources();
        check(!disconnected);
        for (const member of members.slice(i,i+100)) subscribe(member);
        await sleep(150);
    }
    const end = now()+10000;
    while (ready<users && !disconnected && now()<end) await sleep(100);
    report({ready,disconnected,minFree});
    check(ready===users && !disconnected);
}
const timings = new Map();
const failures = {};
let active = 0, peak = 0, errors = 0, confirmed = 0, accounts = 0;
function check(valid) { if (!valid) throw new Error('invalid-response'); }
function validId(value) { return Number.isSafeInteger(value) && value>0; }
function reason(e) {
    if (['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','EADDRINUSE','EMFILE'].includes(e?.code))
        return e.code;
    if (/^(HTTP-\d{3}|invalid-response|invalid-json|timeout|free-memory-under-320-MiB)$/.test(e?.message))
        return e.message;
    return 'unexpected-error';
}
function fail(name, reason) {
    errors++;
    const key = name+'-'+reason;
    failures[key] = (failures[key]||0)+1;
}

function api(member, path, method='GET', payload) {
    const headers = {'Content-Type':'application/json'};
    if (member.cookie) {
        headers.Cookie = member.cookie;
        headers['X-Expected-User'] = String(member.id);
    }
    return new Promise((resolve,reject) => {
        const req = http.request({host:'127.0.0.1',port,method,path,headers,agent},res=>{
            let text = '';
            res.setEncoding('utf8');
            res.on('data',s=>{text+=s;});
            res.on('error', reject);
            res.on('end',()=>{
                if (res.statusCode<200 || res.statusCode>=300) return reject(new Error('HTTP-'+res.statusCode));
                if (path === '/api/accounts') member.cookie = res.headers['set-cookie']?.[0].split(';')[0];
                try { resolve(text ? JSON.parse(text) : null); }
                catch { reject(new Error('invalid-json')); }
            });
        });
        const limit = setTimeout(()=>req.destroy(new Error('timeout')),8000);
        req.on('close',()=>clearTimeout(limit));
        req.on('error',reject);
        req.end(payload ? JSON.stringify(payload) : undefined);
    });
}

async function prepare() {
    let cursor = 0;
    async function worker() {
        while (cursor < users) {
            const i = cursor++;
            const m = {name:'qa72_'+randomUUID(),kind:i%20,index:i,dirty:0};
            const created = await api(m,'/api/accounts','POST',{loginName:m.name,password:randomUUID()});
            check(m.cookie && validId(created.userId) && created.loginName===m.name && created.roleCode==='customer');
            m.id = created.userId;
            if (m.kind === 0) {
                const path = '/api/me/addresses';
                await api(m,path,'POST',{recipient:'实验顾客',phone:'13800000000',location:'测试路 1 号'});
                const [{addressId,revision}] = await api(m,path);
                m.address = {addressId,revision};
            }
            members[i] = m;
            if (++accounts % 1000 === 0) { resources(); report({accounts}); }
        }
    }
    await Promise.all(Array.from({length:5}, worker));
    check(new Set(members.map(m=>m.id)).size===users && new Set(members.map(m=>m.cookie)).size===users);
}

function action(m, cycle, i) {
    const slot = Math.floor(i/20)%4;
    if (m.kind === 0 && cycle===slot+1) return 'order';
    if (m.kind === 0 && cycle===slot+2) return 'pay';
    if (m.kind>=1 && m.kind<=4 && cycle===slot+1) return 'add';
    if (m.kind>=1 && m.kind<=4 && cycle===slot+2) return 'cart';
    if (cycle===0 || cycle===5) return 'profile';
    return (i+cycle)%2 ? 'page' : 'detail';
}

async function operate(m, i, name, period) {
    switch (name) {
        case 'profile': {
            const me = await api(m,'/api/me');
            check(me.userId===m.id && me.loginName===m.name);
            break;
        }
        case 'page':
        case 'refresh': {
            // Include the restock page even in a 20-user smoke test.
            const refresh = name==='refresh';
            const page = refresh && !i ? Math.floor(ids.indexOf(triggerId)/24)+1 :
                i%Math.ceil(ids.length/24)+1;
            const data = await api(m,'/products/page?keyword='+keyword+'&page='+page+
                (refresh ? '&includeCategories=true' : ''));
            check(data.page===page && data.pageSize===24 && data.total===ids.length &&
                data.items.length===Math.min(24,ids.length-(page-1)*24) &&
                data.items.every((p,j)=>p.productId===ids[(page-1)*24+j]));
            if (refresh) {
                check(data.categories?.length===categoryIds.length &&
                    data.categories.every((c,j)=>c.categoryId===categoryIds[j]));
                const trigger = data.items.find(p=>p.productId===triggerId);
                if (trigger) {
                    check(trigger.stockQty===2);
                    catalog.stockChecks++;
                }
                return Boolean(trigger);
            }
            break;
        }
        case 'detail': {
            const id = ids[i%100];
            check((await api(m,'/products/'+id)).productId===id);
            break;
        }
        case 'add':
            await api(m,'/api/me/cart/'+productId,'POST',{quantity:1});
            period.added++;
            break;
        case 'cart': {
            const items = await api(m,'/api/me/cart');
            check(items.length===1 && items[0].quantity===period.minute && items[0].productId===productId);
            break;
        }
        case 'order': {
            orderMinute = period;
            const requestId = randomUUID();
            const result = await api(m,'/api/orders','POST',{...m.address,productId,quantity:1,
                confirmedPrice:1,expectedUserId:m.id,requestId});
            check(result.productId===productId && result.quantity===1 && result.salePrice===1
                && result.orderAmount===1 && result.payStatus==='UNPAID'
                && validId(result.orderId) && !orderIds.has(result.orderId)
                && validId(result.groupId) && !groups.has(result.groupId));
            groups.add(result.groupId);
            orderIds.add(result.orderId);
            // Only a digest goes through the pipe. capacity.py consumes it before logging.
            receiptProofs.push(createHash('sha256')
                .update([requestId,m.id,result.orderId,result.groupId].join(':')).digest('hex'));
            m.payment = {groupId:result.groupId,period};
            break;
        }
        case 'pay': {
            const payment = m.payment;
            check(payment?.period===period);
            m.payment = null; // A failed request also consumes this slot. Never retry in a later minute.
            await api(m,'/api/me/groups/'+payment.groupId+'/pay','PUT',{});
            period.confirmed++;
            confirmed++;
            break;
        }
    }
}

// Keep the open-loop base schedule independent of the additional reads. Both
// use the same HTTP pool and bound on outstanding work. A dropped slot fails.
async function issue(member, name, due, minute) {
    if (active>=384) { fail(name,'dropped'); return; }
    active++;
    peak = Math.max(active,peak);
    try {
        if (streams && (name==='order' || name==='pay' || name==='add')) {
            if (member.waiting) fail('stream','missing-private');
            member.waiting = {topic:name==='add'?'cart':'orders',minute};
        }
        const stock = await operate(member,member.index,name,minute);
        const finished = now();
        if (name!=='refresh') {
            if (!timings.has(name)) timings.set(name,[]);
            timings.get(name).push(finished-due);
            minute.base.push(finished-due);
        }
        return {finished,stock};
    } catch (e) { fail(name,reason(e)); }
    finally { active--; }
}

function onCatalog(member) {
    const received = now();
    catalog.events++;
    if (received<begin+10000 && !member.initialPush) {
        member.initialPush = true;
        member.restockPending = true;
        pushes.push(received-changeStart);
    }
    member.followupPush = orderMinute;
    member.dirty++;
    if (!member.timer) schedule(member);
}

function schedule(member) {
    // Match Gogo.live: coalesce up to a fixed deadline. Events that arrive
    // while reading remain dirty and start a new window only after completion.
    const delay = 120+Math.floor(Math.random()*2800);
    const due = now()+delay;
    // Bucket by scheduled HTTP start, folding the drain into the last minute.
    const minute = minutes[Math.min(minutes.length-1,Math.floor((due-begin)/60000))];
    minute.batches++;
    catalog.batches++;
    catalog.pending++;
    if (due>=deadline) catalog.tailDue++;
    member.timer = setTimeout(async () => {
        const events = member.dirty, afterOrder = member.followupPush, restock = member.restockPending;
        member.dirty = 0;
        member.restockPending = false;
        const result = await issue(member,'refresh',due,minute);
        if (result) {
            const {finished,stock} = result;
            const latency = Math.max(0,finished-due);
            minute.refresh.push(latency);
            catalog.covered += events;
            if (finished>=deadline) catalog.tail++;
            if (restock) {
                // A late completion misses the pre-order gate but is still a latency sample.
                if (finished<begin+10000) catalog.initial++;
                firstReads.push(latency);
                restockToRead.push(finished-changeStart);
                if (stock) restockToStock.push(finished-changeStart);
            } else laterReads.push(latency);
            if (afterOrder && member.followup!==afterOrder) {
                member.followup = afterOrder;
                afterOrder.followup++;
                catalog.followup++;
            }
        }
        catalog.pending--;
        member.timer = null;
        if (member.dirty) schedule(member);
    }, delay);
}

function stats(times) {
    times.sort((a,b)=>a-b);
    const at = p=>times.length ? +times[Math.ceil(times.length*p)-1].toFixed(2) : null;
    return {count:times.length,p50:at(.50),p95:at(.95),p99:at(.99)};
}

function withinLimits(metric) {
    return metric.count>0 && metric.p95<=300 && metric.p99<=1000;
}

function summarize(period) {
    const base = stats(period.base), refresh = stats(period.refresh);
    const passed = base.count===users*6 && withinLimits(base) &&
        period.confirmed===users/20 && period.added===users/5 &&
        (!streams || period.notifications===users*.3) &&
        (!storefront || (period.followup===users && refresh.count===period.batches && withinLimits(refresh)));
    if (!passed) fail('minute-'+period.minute,'target');
    return {...period,base,refresh,passed};
}

async function run() {
    check(Number.isInteger(port) && port>=1024 && port<=65535 && port!==8080 &&
        Number.isInteger(users) && users>=20 && users<=10000 && users%20===0 && rps===users/10 &&
        typeof streams==='boolean' && typeof storefront==='boolean' &&
        validId(productId) && typeof keyword==='string' && keyword.length>0 &&
        Array.isArray(ids) && ids.length>=100 && ids.every(validId) &&
        (seconds===60 || (seconds===180 && storefront)) &&
        (!storefront || (streams && ids.includes(triggerId) && triggerId!==productId &&
            Array.isArray(categoryIds) && categoryIds.every(validId))));
    const repeats = seconds/60;
    for (let minute=1;minute<=repeats;minute++) {
        minutes.push({minute,base:[],refresh:[],batches:0,confirmed:0,added:0,notifications:0,followup:0});
    }
    const start = now();
    await prepare();
    report({accounts,setup_seconds:+((now()-start)/1000).toFixed(2)});
    if (streams) await subscribeAll();
    const planned = users*6*repeats;
    begin = now();
    deadline = begin+seconds*1000;
    let probe = 0;
    let cursor = 0;
    while (cursor < planned) {
        if (now()-begin>=probe) { resources(); probe+=500; }
        if (storefront && changeStart===undefined && now()-begin>=2000) {
            changeStart = now();
            report({phase:'change',at_ms:+(changeStart-begin).toFixed(2)});
        }
        const end = Math.min(planned, Math.floor((now()-begin)*rps/1000)+1);
        for (;cursor<end;cursor++) {
            const i = cursor%users, member = members[i], due = begin+cursor*1000/rps;
            const cycle = Math.floor(cursor/users);
            const name = action(member,cycle%6,i);
            issue(member,name,due,minutes[Math.floor(cycle/6)]);
        }
        await sleep(1);
    }
    while (active || now()<deadline) await sleep(10);
    if (streams) {
        const limit = now()+15000;
        while ((notifications<users*.3*repeats || catalog.pending || (storefront && catalog.followup<users*repeats))
               && now()<limit) {
            resources();
            await sleep(20);
        }
        const mismatches = members.filter(m=>m.orders!==(m.kind===0?2*repeats:0) ||
            m.cart!==(m.kind>=1 && m.kind<=4?repeats:0) || m.waiting).length;
        report({ready,pulse,disconnected,notifications,mismatches,minFree});
        if (pulse!==users || disconnected || mismatches) errors++;
    }
    const elapsed = (now()-begin)/1000;
    const extra = {};
    if (storefront) {
        const refresh = stats(firstReads.concat(laterReads));
        Object.assign(extra,{catalog,push:stats(pushes),refresh,
            restockToRead:stats(restockToRead),restockToStock:stats(restockToStock),
            initialRefresh:stats(firstReads),laterRefresh:stats(laterReads)});
        if (pushes.length!==users || catalog.initial!==users || catalog.followup!==users*repeats ||
            !restockToStock.length || catalog.pending || catalog.covered!==catalog.events ||
            refresh.count!==catalog.batches || !withinLimits(refresh)) errors++;
    }
    const overall = stats([...timings.values()].flat());
    for (const [name,times] of timings) report({name,...stats(times)});
    const breakdown = minutes.map(summarize);
    const passed = !errors && overall.count===planned && confirmed===users/20*repeats &&
        groups.size===confirmed && withinLimits(overall);
    report({accounts,planned,peak,overall,errors,failures,confirmed,receiptProofs,minutes:breakdown,...extra,
            elapsed_seconds:+elapsed.toFixed(3),passed});
    if (!passed) process.exitCode=1;
}
run().catch(e=>{
    report({error:reason(e),accounts,passed:false});
    process.exitCode = 1;
}).finally(()=>{
    if (storefront) for (const m of members) clearTimeout(m?.timer);
    subscriptions.destroy();
    agent.destroy();
});
