// Run only via capacity.py --customers against its disposable loopback instance.
// Prepare distinct accounts using the unmodified registration / session flow.
'use strict';
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {setTimeout:sleep} = require('node:timers/promises');
const {port, users, productId, keyword, ids, rps, streams, storefront, categoryIds, triggerId} =
    JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const agent = new http.Agent({keepAlive:true,maxSockets:192,maxFreeSockets:96});
const report = obj => console.log(JSON.stringify(obj));
const now = () => performance.now();
const members = [], groups = new Set();
const subscriptions = new http.Agent({keepAlive:true,maxSockets:users,maxFreeSockets:1});
const freeMiB = () => Math.floor(require('node:os').freemem()/1048576);
let ready = 0, pulse = 0, disconnected = 0, notifications = 0, minFree = Infinity;
let begin, changeStart, firstOrder, deadline;
const catalog = {events:0, covered:0, initial:0, followup:0, batches:0, pending:0, tail:0, tailDue:0,
    stockChecks:0};
const pushes = [], firstReads = [], laterReads = [];

function resources() {
    minFree = Math.min(minFree, freeMiB());
    if (minFree<320) throw new Error('Host free memory under 320 MiB');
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
                if (!opened && record.includes('event:ready')) { opened=true; ready++; }
                if (!heartbeat && record.includes('keepalive')) { heartbeat=true; pulse++; }
                if (!record.includes('event:change')) continue;
                try {
                    const {topics} = JSON.parse(record.split('data:')[1]);
                    check(opened && Array.isArray(topics) && topics.length>0);
                    for (const topic of topics) {
                        if (topic==='catalog' && storefront) {
                            check(changeStart!==undefined);
                            onCatalog(member);
                        } else {
                            check(topic==='cart' || topic==='orders');
                            member[topic]++;
                            notifications++;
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
            check(m.cookie && created.loginName===m.name && created.roleCode==='customer');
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

async function operate(m, i, name) {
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
            break;
        case 'cart': {
            const items = await api(m,'/api/me/cart');
            check(items.length===1 && items[0].quantity===1 && items[0].productId===productId);
            break;
        }
        case 'order': {
            firstOrder ??= now();
            const result = await api(m,'/api/orders','POST',{...m.address,productId,quantity:1,
                confirmedPrice:1,expectedUserId:m.id,requestId:randomUUID()});
            check(result.productId===productId && result.orderAmount===1 && result.payStatus==='UNPAID'
                && result.groupId>0 && !groups.has(result.groupId));
            groups.add(result.groupId);
            m.groupId = result.groupId;
            break;
        }
        case 'pay':
            check(m.groupId);
            await api(m,'/api/me/groups/'+m.groupId+'/pay','PUT',{});
            confirmed++;
            break;
    }
}

// Keep the open-loop base schedule independent of the additional reads. Both
// use the same HTTP pool and bound on outstanding work. A dropped slot fails.
async function issue(member, name, due) {
    if (active>=384) { fail(name,'dropped'); return; }
    active++;
    peak = Math.max(active,peak);
    try {
        await operate(member,member.index,name);
        const finished = now();
        if (name!=='refresh') {
            if (!timings.has(name)) timings.set(name,[]);
            timings.get(name).push(finished-due);
        }
        return finished;
    } catch (e) { fail(name,e.code||e.message); }
    finally { active--; }
}

function onCatalog(member) {
    const received = now();
    catalog.events++;
    if (received<begin+10000 && !member.initialPush) {
        member.initialPush = true;
        pushes.push(received-changeStart);
    }
    if (firstOrder!==undefined) member.followupPush = true;
    member.dirty++;
    if (!member.timer) schedule(member);
}

function schedule(member) {
    // Match Gogo.live: coalesce up to a fixed deadline. Events that arrive
    // while reading remain dirty and start a new window only after completion.
    const delay = 120+Math.floor(Math.random()*2800);
    const due = now()+delay;
    catalog.batches++;
    catalog.pending++;
    if (due>=deadline) catalog.tailDue++;
    member.timer = setTimeout(async () => {
        const events = member.dirty, afterOrder = member.followupPush;
        member.dirty = 0;
        const finished = await issue(member,'refresh',due);
        if (finished!==undefined) {
            const latency = Math.max(0,finished-due);
            catalog.covered += events;
            if (finished>=deadline) catalog.tail++;
            if (finished<begin+10000 && !member.initial) {
                member.initial = true;
                catalog.initial++;
                firstReads.push(latency);
            } else laterReads.push(latency);
            if (afterOrder && !member.followup) {
                member.followup = true;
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
    const at = p=>+times[Math.ceil(times.length*p)-1]?.toFixed(2);
    return {count:times.length,p50:at(.50),p95:at(.95),p99:at(.99)};
}

async function run() {
    const start = now();
    await prepare();
    report({accounts,setup_seconds:+((now()-start)/1000).toFixed(2)});
    if (streams) await subscribeAll();
    const planned = users*6;
    begin = now();
    deadline = begin+60000;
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
            const name = action(member, Math.floor(cursor/users), i);
            issue(member,name,due);
        }
        await sleep(1);
    }
    while (active || now()<deadline) await sleep(10);
    if (streams) {
        const limit = now()+15000;
        while ((notifications<users*.3 || catalog.pending || (storefront && catalog.followup<users))
               && now()<limit) {
            resources();
            await sleep(20);
        }
        const mismatches = members.filter(m=>m.orders!==(m.kind===0?2:0) ||
            m.cart!==(m.kind>=1 && m.kind<=4?1:0)).length;
        report({ready,pulse,disconnected,notifications,mismatches,minFree});
        if (pulse!==users || disconnected || mismatches) errors++;
    }
    const elapsed = (now()-begin)/1000;
    const extra = {};
    if (storefront) {
        const refresh = stats(firstReads.concat(laterReads));
        Object.assign(extra,{catalog,push:stats(pushes),refresh,
            initialRefresh:stats(firstReads),laterRefresh:stats(laterReads)});
        if (pushes.length!==users || catalog.initial!==users || catalog.followup!==users ||
            !catalog.stockChecks || catalog.pending || catalog.covered!==catalog.events ||
            refresh.count!==catalog.batches || refresh.p95>300 || refresh.p99>1000) errors++;
    }
    const overall = stats([...timings.values()].flat());
    for (const [name,times] of timings) report({name,...stats(times)});
    const passed = !errors && overall.count===planned && confirmed===users/20 &&
        groups.size===confirmed && overall.p95<=300 && overall.p99<=1000;
    report({accounts,planned,peak,overall,errors,failures,confirmed,...extra,
            elapsed_seconds:+elapsed.toFixed(3),passed});
    if (!passed) process.exitCode=1;
}
run().catch(e=>{
    report({error:e.code||e.message,accounts,passed:false});
    process.exitCode = 1;
}).finally(()=>{
    if (storefront) for (const m of members) clearTimeout(m?.timer);
    subscriptions.destroy();
    agent.destroy();
});
