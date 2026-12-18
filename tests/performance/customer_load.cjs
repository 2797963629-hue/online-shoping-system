// Run only via capacity.py --customers against its disposable loopback instance.
// Prepare distinct accounts using the unmodified registration / session flow.
'use strict';
const http = require('node:http');
const {randomUUID} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const {setTimeout:sleep} = require('node:timers/promises');
const {port, users, productId, keyword, ids, rps, streams} = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
const agent = new http.Agent({keepAlive:true,maxSockets:192,maxFreeSockets:96});
const report = obj => console.log(JSON.stringify(obj));
const now = () => performance.now();
const members = [], groups = new Set();
const subscriptions = new http.Agent({keepAlive:true,maxSockets:users,maxFreeSockets:1});
const freeMiB = () => Math.floor(require('node:os').freemem()/1048576);
let ready = 0, pulse = 0, disconnected = 0, notifications = 0, minFree = Infinity;

function resources() {
    minFree = Math.min(minFree, freeMiB());
    if (minFree<320) throw new Error('Host free memory under 320 MiB');
}

function subscribe(member) {
    let closed = false, opened = false, heartbeat = false, tail = '';
    const close = () => { if (!closed) disconnected++; closed = true; };
    member.orders = member.cart = 0;
    const req = http.get({host:'127.0.0.1', port, agent:subscriptions, path:'/api/events?scope=customer',
        headers:{Cookie:member.cookie,'X-Expected-User':String(member.id)}},res=>{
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
                    check(topics.length===1 && ['cart','orders'].includes(topics[0]));
                    member[topics[0]]++;
                    notifications++;
                } catch { errors++; }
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
            const m = {name:'qa72_'+randomUUID(),kind:i%20};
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
            if (++accounts % 1000 === 0) report({accounts});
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
        case 'page': {
            const page = i%42+1;
            const data = await api(m,'/products/page?keyword='+keyword+'&page='+page);
            check(data.page===page && data.total===ids.length &&
                data.items.length===Math.min(24,ids.length-(page-1)*24) &&
                data.items.every((p,j)=>p.productId===ids[(page-1)*24+j]));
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
    const begin = now(), planned = users*6;
    let probe = 0;
    let cursor = 0;
    while (cursor < planned) {
        if (now()-begin>=probe) { resources(); probe+=500; }
        const end = Math.min(planned, Math.floor((now()-begin)*rps/1000)+1);
        for (;cursor<end;cursor++) {
            const i = cursor%users, member = members[i], due = begin+cursor*1000/rps;
            const name = action(member, Math.floor(cursor/users), i);
            const fail = reason => {
                errors++;
                const key = name+'-'+reason;
                failures[key] = (failures[key]||0)+1;
            };
            if (active>=384) { fail('dropped'); continue; }
            active++;
            peak = Math.max(active,peak);
            operate(member,i,name).then(()=>{
                if (!timings.has(name)) timings.set(name,[]);
                timings.get(name).push(now()-due);
            }).catch(e=>fail(e.code||e.message)).finally(()=>active--);
        }
        await sleep(1);
    }
    while (active) await sleep(10);
    const elapsed = (now()-begin)/1000;
    if (streams) {
        const limit = now()+5000;
        while (notifications < users*.3 && now()<limit) await sleep(50);
        const mismatches = members.filter(m=>m.orders!==(m.kind===0?2:0) ||
            m.cart!==(m.kind>=1 && m.kind<=4?1:0)).length;
        report({ready,pulse,disconnected,notifications,mismatches,minFree});
        if (pulse!==users || disconnected || mismatches) errors++;
    }
    const overall = stats([...timings.values()].flat());
    for (const [name,times] of timings) report({name,...stats(times)});
    const passed = !errors && overall.count===planned && confirmed===users/20 &&
        groups.size===confirmed && overall.p95<=300 && overall.p99<=1000;
    report({accounts,planned,peak,overall,errors,failures,confirmed,
            elapsed_seconds:+elapsed.toFixed(3),passed});
    if (!passed) process.exitCode=1;
}
run().catch(e=>{
    report({error:e.code||e.message,accounts,passed:false});
    process.exitCode = 1;
}).finally(()=>{ subscriptions.destroy(); agent.destroy(); });
