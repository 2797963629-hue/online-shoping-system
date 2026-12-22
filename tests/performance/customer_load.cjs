// Run only via capacity.py --customers against its disposable test instance.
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
const driver = require('./customer_workers.cjs');
const worker = process.send && driver.worker;
const config = worker ? worker.config : readConfig();
const {port, users, productId, keyword, ids, rps, seconds=60, streams, storefront,
    categoryIds, triggerId, stagger='candidate',appHost:host='127.0.0.1'} = config;
function option(name, fallback) {
    const value = process.env?.[name];
    if (value===undefined) return fallback;
    return /^[1-9]\d{0,4}$/.test(value) && Number(value)<=65535 ? Number(value) : 0;
}
const workers = option('GOUGO_LOAD_WORKERS',1);
const sockets = option('GOUGO_LOAD_SOCKETS',192), limit = option('GOUGO_LOAD_LIMIT',384);
const warmMode = process.env?.GOUGO_WARM_READS ?? '0';
const warm = warmMode==='1';
const splitMode = process.env?.GOUGO_SPLIT_SETUP ?? '0';
const splitSetup = splitMode==='1';
function allowedHost(host) {
    if (host==='127.0.0.1') return true;
    if (typeof host!=='string' || !require('node:net').isIPv4(host)) return false;
    const [a,b] = host.split('.').map(Number);
    return a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168);
}
const pool = workers>1 && driver;
const budget = total => worker ? pool.share(total,worker.rank,workers) : total;
function httpPool(totalSockets,totalLimit) {
    const maxSockets = budget(totalSockets);
    const agent = new http.Agent({keepAlive:true,maxSockets,maxFreeSockets:Math.ceil(maxSockets/2)});
    return {agent,maxSockets,limit:budget(totalLimit),active:0};
}
// Split the global budgets before apportioning each pool across shards.
const isolate = config.isolate===true;
const baseSockets = isolate ? Math.floor(sockets/3) : sockets;
const baseLimit = isolate ? Math.floor(limit/4) : limit;
const basePool = httpPool(baseSockets,baseLimit);
const refreshPool = isolate ? httpPool(sockets-baseSockets,limit-baseLimit) : basePool;
const report = obj => console.log(JSON.stringify(obj));
const now = pool ? pool.now : () => performance.now();
const trace = worker && pool.recorder();
const orderTimes = [];
let followups, audience, journal, samples;
const precise = config.precise===true;
const changes = {received:0,skipped:0,fallbacks:0,restockRecipients:0,finalStockReaders:0};
const updates = histogram(), finalReaders = new Set();
// capacity.py doubles the starting stock only for the half-hour workload.
const expectedStock = users*(seconds===1800 ? 2 : 1) - users/20*(seconds/60);
const members = [], groups = new Set(), orderIds = new Set(), receiptProofs = [];
const subscriptions = new http.Agent({keepAlive:true,maxSockets:users,maxFreeSockets:1});
const freeMiB = () => Math.floor(require('node:os').freemem()/1048576);
let ready = 0, pulse = 0, disconnected = 0, notifications = 0, minFree = Infinity;
let attempted = 0, firstStreamFailure, rejectHandshake;
const streamCodes = new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','EADDRINUSE','EMFILE',
    'EADDRNOTAVAIL','ENFILE','ENOBUFS','ENETUNREACH','EHOSTUNREACH','ECONNABORTED']);
let begin, changeStart, orderMinute, deadline;
const catalog = {events:0, covered:0, initial:0, followup:0, batches:0, pending:0, tail:0, tailDue:0,
    stockChecks:0};
const baseTimes = histogram(), refreshTimes = histogram(), firstReads = histogram(), laterReads = histogram();
const pushes = histogram(), pushToStart = histogram(), startToRead = histogram();
const restockToRead = histogram(), restockToStock = histogram();
const refreshStarts = {all:0, initial:0, later:0}, refreshPeak1s = {...refreshStarts};
const countAll = startCounter('all'), countInitial = startCounter('initial'), countLater = startCounter('later');
const minutes = [];

// Monotonic HTTP write times, in (t - 1000, t]. Compact expired entries in
// batches rather than shifting an array or keeping an entire run of starts.
function startCounter(scope) {
    let times = [], left = 0;
    return at => {
        while (left<times.length && times[left]<=at-1000) left++;
        if (left>=1024 && left*2>=times.length) {
            times = times.slice(left);
            left = 0;
        }
        times.push(at);
        refreshStarts[scope]++;
        refreshPeak1s[scope] = Math.max(refreshPeak1s[scope],times.length-left);
    };
}

function resources() {
    minFree = Math.min(minFree, freeMiB());
    if (minFree<320) throw new Error('free-memory-under-320-MiB');
    if (journal?.errored) throw new Error('diagnostics-failed');
}

async function openJournal(directory) {
    const file = require('node:path').join(directory,'worker-'+(worker?.rank??0)+'.jsonl');
    journal = require('node:fs').createWriteStream(file,{flags:'wx',mode:0o600});
    // Fail before registering if the private output cannot be opened. During
    // the run the stream writes asynchronously, outside the request schedule.
    journal.on('error',()=>{}); // Check .errored at probes and on close. Never log the path.
    try { await require('node:events').once(journal,'open'); }
    catch { throw new Error('diagnostics-failed'); }
    samples = driver.queueSamples(row=>journal.write(JSON.stringify(row)+'\n'));
}

async function closeJournal() {
    if (!journal || journal.writableEnded || journal.destroyed) return;
    samples?.flush();
    await new Promise(resolve=>journal.end(resolve));
}

function subscribe(member,onReady) {
    attempted++;
    let closed = false, opened = false, heartbeat = false, tail = '';
    function close(cause) {
        // An HTTP rejection can also emit error and close on both objects.
        // Count the connection once and never overwrite its original cause.
        if (closed) return;
        closed = true;
        disconnected++;
        firstStreamFailure ??= {at:now(),error:'sse-'+cause};
        if (rejectHandshake) rejectHandshake(new Error(firstStreamFailure.error));
    }
    const ended = ()=>close(opened ? 'closed-after-ready' : 'closed-before-ready');
    const failed = e=>close(streamCodes.has(e?.code) ? e.code : 'socket-error');
    member.orders = member.cart = 0;
    const path = storefront ? '/api/events?scope=storefront&expectedUserId='+member.id :
        '/api/events?scope=customer';
    const headers = {Cookie:member.cookie};
    if (!storefront) headers['X-Expected-User'] = String(member.id);
    function receive(res) {
        res.on('close',ended);
        res.on('error',failed);
        if (res.statusCode!==200) {
            close(Number.isInteger(res.statusCode) && res.statusCode>=100 && res.statusCode<=599
                ? 'HTTP-'+res.statusCode : 'invalid-status');
            return res.destroy();
        }
        if (!/^text\/event-stream\s*(?:;|$)/i.test(res.headers['content-type']||'')) {
            close('content-type');
            return res.destroy();
        }
        res.setEncoding('utf8');
        res.on('data',chunk=>{
            if (closed) return;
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
                if (!opened && event==='ready') {
                    opened = true;
                    ready++;
                    onReady?.();
                }
                if (event!=='change') continue;
                try {
                    const change = JSON.parse(data), {topics} = change;
                    check(opened && Array.isArray(topics) && topics.length>0);
                    // The storefront treats stray stock IDs as an unscoped
                    // catalog frame. Count one broadcast even for duplicate topics.
                    if (precise && (change.stockIds!==undefined || topics.includes('catalog'))) {
                        check(changeStart!==undefined);
                        onCatalog(member,change);
                    }
                    for (const topic of topics) {
                        if (topic==='catalog' && storefront) {
                            if (precise) continue;
                            check(changeStart!==undefined);
                            onCatalog(member,change);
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
    }
    try {
        const req = http.get({host,port,agent:subscriptions,path,headers},receive);
        req.on('error',failed);
        req.on('close',ended);
    } catch (e) { failed(e); }
}

async function subscribeAll() {
    const {size,delay} = worker ? pool.streamBatch(users,workers) : {size:100,delay:150};
    // The first real subscriber remains open. Never send its cookie twice.
    for (let i=attempted; i<members.length && !disconnected; i+=size) {
        resources();
        for (const member of members.slice(i,i+size)) {
            subscribe(member);
            if (disconnected) break;
        }
        await sleep(delay);
    }
    const end = now()+10000;
    while (ready<members.length && !disconnected && now()<end) await sleep(100);
    if (firstStreamFailure) throw new Error(firstStreamFailure.error);
    if (ready!==members.length) throw new Error('sse-ready-timeout');
    if (!worker) report({ready,disconnected,minFree});
}

// A ready shard must still fail immediately if a stream closes while
// another shard is handshaking. Do not mask it with the later timeout.
async function waitForStart(first) {
    const failure = new Promise((_,reject)=>{rejectHandshake = reject;});
    try {
        if (first) {
            resources();
            let timer;
            try {
                await Promise.race([failure,new Promise((resolve,reject)=>{
                    timer = setTimeout(()=>reject(new Error('sse-ready-timeout')),10000);
                    subscribe(members[0],resolve);
                })]);
            } finally { clearTimeout(timer); }
            if (firstStreamFailure) throw new Error(firstStreamFailure.error);
            await Promise.race([failure,worker.barrier('firstReady',{ready,attempted,disconnected})]);
        }
        if (streams) await Promise.race([failure,subscribeAll()]);
        return await Promise.race([failure,worker.barrier('subscribed',{ready,disconnected,minFree})]);
    } finally { rejectHandshake = undefined; }
}
const timings = new Map();
const failures = {};
let active = 0, peak = 0, errors = 0, confirmed = 0, accounts = 0;
function check(valid) { if (!valid) throw new Error('invalid-response'); }
function validId(value) { return Number.isSafeInteger(value) && value>0; }
function reason(e) {
    if (/^sse-(?:HTTP-[1-5]\d\d|invalid-status|content-type|ready-timeout|closed-(?:before|after)-ready|socket-error)$/.test(e?.message) ||
        (e?.message?.startsWith('sse-') && streamCodes.has(e.message.slice(4)))) return e.message;
    if (['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','EADDRINUSE','EMFILE'].includes(e?.code))
        return e.code;
    if (/^(HTTP-\d{3}|invalid-response|invalid-json|timeout|worker-exit|worker-timeout|diagnostics-failed|free-memory-under-320-MiB)$/.test(e?.message))
        return e.message;
    return 'unexpected-error';
}
function fail(name, reason) {
    errors++;
    const key = name+'-'+reason;
    failures[key] = (failures[key]||0)+1;
}

// Per process: 42 storefront pages, with and without categories. Keep only
// the last decoded body per path. Page objects are read-only in operate().
const parsedPages = new Map();
function parseResponse(text, path, method) {
    if (!text) return null;
    if (method!=='GET' || !path.startsWith('/products/page?') || path.length>512 || text.length>16384)
        return JSON.parse(text);
    const previous = parsedPages.get(path);
    // Compare the complete UTF-8 decoded response after end. Even a hit must
    // pass the normal page, product, category and current stock checks.
    if (previous?.text===text) return previous.value;
    const value = JSON.parse(text);
    if (previous || parsedPages.size<84) parsedPages.set(path,{text,value});
    return value;
}

function api(member, path, method='GET', payload, onSent, agent=basePool.agent) {
    const headers = {'Content-Type':'application/json'};
    if (member.cookie) {
        headers.Cookie = member.cookie;
        headers['X-Expected-User'] = String(member.id);
    }
    return new Promise((resolve,reject) => {
        const req = http.request({host,port,method,path,headers,agent},res=>{
            let text = '';
            res.setEncoding('utf8');
            res.on('data',s=>{text+=s;});
            res.on('error', reject);
            res.on('end',()=>{
                if (res.statusCode<200 || res.statusCode>=300) return reject(new Error('HTTP-'+res.statusCode));
                if (path === '/api/accounts') member.cookie = res.headers['set-cookie']?.[0].split(';')[0];
                try { resolve(parseResponse(text,path,method)); }
                catch { reject(new Error('invalid-json')); }
            });
        });
        const limit = setTimeout(()=>req.destroy(new Error('timeout')),8000);
        req.on('close',()=>clearTimeout(limit));
        req.on('error',reject);
        // finish is after HTTP pool queueing, when the request has been handed to the OS.
        if (onSent) req.once('finish',onSent);
        req.end(payload ? JSON.stringify(payload) : undefined);
    });
}

async function prepare() {
    const indices = [], idle = [];
    for (let i=0;i<users;i++) if (!worker || pool.owner(i,workers)===worker.rank) indices.push(i);
    let cursor = 0;
    async function register() {
        while (cursor < indices.length) {
            const pos = cursor++, i = indices[pos];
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
            members[pos] = m;
            if (splitSetup) idle.push({member:m,due:now()+600000});
            if (++accounts % 1000 === 0) {
                resources();
                if (worker) process.send({type:'accounts',accounts});
                else report({accounts});
            }
        }
    }
    async function registerAll() {
        await Promise.all(Array.from({length:splitSetup ? 3 : budget(5)}, register));
        const ids = members.map(m=>m.id);
        if (worker) {
            const cookies = members.map(m=>createHash('sha256').update(m.cookie).digest('hex'));
            return worker.barrier('prepared',{ids,cookies});
        }
        check(new Set(ids).size===users && new Set(members.map(m=>m.cookie)).size===users);
    }
    const release = splitSetup ? await maintainSessions(registerAll(),idle) : await registerAll();
    return warm ? warmReads() : release;
}

// Keep the oldest idle sessions alive while this shard or its peer is still
// registering. Direct profile checks never enter the timed request statistics.
async function maintainSessions(registered,idle) {
    let finished = false;
    async function refresh() {
        let count = 0;
        while (!finished) {
            await sleep(85);
            if (finished || !idle.length || now()<idle[0].due) continue;
            const {member} = idle.shift();
            await operate(member,member.index,'profile');
            count++;
            idle.push({member,due:now()+600000});
        }
        return count;
    }
    const [,keepAliveProfiles] = await Promise.all([registered.finally(()=>{finished=true;}),refresh()]);
    return worker.barrier('drained',{keepAliveProfiles});
}

// Only run after global identity checks. Reuse the real HTTP session and
// response checks, bypassing the timed scheduler and its counters entirely.
async function warmReads() {
    let cursor = 0, warmProfiles = 0, warmPages = 0;
    async function read() {
        while (cursor<members.length) {
            const member = members[cursor++];
            await operate(member,member.index,'profile');
            warmProfiles++;
            await operate(member,member.index,'warm-page');
            warmPages++;
        }
    }
    const parallel = Math.min(budget(16),basePool.maxSockets,basePool.limit);
    try {
        await Promise.all(Array.from({length:parallel},read));
    } catch (e) {
        cursor = members.length;
        throw e;
    }
    return worker.barrier('warmed',{warmProfiles,warmPages});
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

async function operate(m, i, name, period, onSent, stockOnly=false) {
    switch (name) {
        case 'profile': {
            const me = await api(m,'/api/me');
            check(me.userId===m.id && me.loginName===m.name);
            break;
        }
        case 'page':
        case 'warm-page':
        case 'refresh': {
            const refresh = name!=='page', categories = refresh && !stockOnly;
            const page = refresh ? audience.page(i) : i%Math.ceil(ids.length/24)+1;
            const data = await api(m,'/products/page?keyword='+keyword+'&page='+page+
                (categories ? '&includeCategories=true' : ''),'GET',undefined,onSent,
                name==='refresh' ? refreshPool.agent : basePool.agent);
            check(data.page===page && data.pageSize===24 && data.total===ids.length &&
                data.items.length===Math.min(24,ids.length-(page-1)*24) &&
                data.items.every((p,j)=>p.productId===ids[(page-1)*24+j]));
            if (refresh) {
                if (categories) check(data.categories?.length===categoryIds.length &&
                    data.categories.every((c,j)=>c.categoryId===categoryIds[j]));
                const trigger = data.items.find(p=>p.productId===triggerId);
                if (trigger) check(trigger.stockQty===(name==='warm-page' ? 1 : 2));
                if (precise && audience.followup.has(i)) {
                    const item = data.items.find(p=>p.productId===productId);
                    check(validId(item?.stockQty));
                    if (name==='refresh') {
                        samples?.stock(now()-begin,item.stockQty);
                        // Reads are serialized for each member. A stale later
                        // response must undo credit for an earlier correct one.
                        if (item.stockQty===expectedStock) finalReaders.add(i);
                        else finalReaders.delete(i);
                    }
                }
                if (trigger && name==='refresh') catalog.stockChecks++;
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
            const requestId = randomUUID();
            const result = await api(m,'/api/orders','POST',{...m.address,productId,quantity:1,
                confirmedPrice:1,expectedUserId:m.id,requestId},()=>{
                // A slot waiting for a socket cannot yet cause a catalog change.
                orderMinute = period;
                if (worker) orderTimes[period.minute-1] = Math.min(orderTimes[period.minute-1],now());
            });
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

// The two schedules share a pool by default. Isolated reads may never
// consume a base slot, and a dropped slot in either pool still fails.
async function issue(member, name, due, minute, onSent, stockOnly=false) {
    const target = name==='refresh' ? refreshPool : basePool;
    if (target.active>=target.limit) {
        samples?.request(now()-begin,name,target,true);
        fail(name,'dropped');
        return;
    }
    if (trace) trace.enter();
    target.active++;
    active++;
    peak = Math.max(active,peak);
    try {
        if (streams && (name==='order' || name==='pay' || name==='add')) {
            if (member.waiting) fail('stream','missing-private');
            member.waiting = {topic:name==='add'?'cart':'orders',minute};
        }
        const operation = operate(member,member.index,name,minute,onSent,stockOnly);
        samples?.request(now()-begin,name,target);
        const stock = await operation;
        const finished = now();
        if (name!=='refresh') {
            if (!timings.has(name)) timings.set(name,histogram());
            record(finished-due,baseTimes,minute.base,timings.get(name));
        }
        return {finished,stock};
    } catch (e) { fail(name,reason(e)); }
    finally { target.active--; active--; if (trace) trace.leave(); }
}

// Match the browser's stockScope. A mixed or future frame cannot narrow a read.
function stockScope(change) {
    const {topics,stockIds} = change;
    if (topics.length===1 && topics[0]==='catalog' && Array.isArray(stockIds) &&
        stockIds.length && stockIds.length<=64 && stockIds.every(validId) &&
        Object.keys(change).length===2) return stockIds;
}

function onCatalog(member,change) {
    const received = now();
    let initial = true, followup = true;
    if (precise) {
        changes.received++;
        const scope = stockScope(change), i = member.index;
        // Count the unique stream before filtering its page, even when a
        // repeated restock notification is merged into the same read.
        if (received<begin+10000 && !member.gotRestock && scope?.includes(triggerId)) {
            member.gotRestock = true;
            changes.restockRecipients++;
        }
        if (!scope) {
            changes.fallbacks++;
            member.fullRead = true;
        } else if (!scope.some(id=>audience.pages.get(id)===audience.page(i))) {
            changes.skipped++;
            return;
        }
        initial = audience.initial.has(i) && (!scope || scope.includes(triggerId));
        followup = audience.followup.has(i) && (!scope || scope.includes(productId));
        if (!member.dirty) member.firstChange = received;
    }
    catalog.events++;
    if (initial && received<begin+10000 && member.initialPush===undefined) {
        member.initialPush = received;
        member.restockPending = true;
        record(received-changeStart,pushes);
    }
    if (followup) member.followupPush = worker ? received : orderMinute;
    member.dirty++;
    if (!member.timer) schedule(member);
}

function schedule(member) {
    // Match Gogo.live: coalesce up to a fixed deadline. Events that arrive
    // while reading remain dirty and start a new window only after completion.
    const delay = 120+Math.floor(Math.random()*(stagger==='legacy' ? 2800 : 480));
    const due = now()+delay;
    // Bucket by scheduled HTTP start, folding the drain into the last minute.
    const minute = minutes[Math.min(minutes.length-1,Math.floor((due-begin)/60000))];
    minute.batches++;
    catalog.batches++;
    catalog.pending++;
    if (due>=deadline) catalog.tailDue++;
    member.timer = setTimeout(async () => {
        const events = member.dirty, afterOrder = member.followupPush, restock = member.restockPending;
        const firstChange = member.firstChange, stockOnly = precise && !member.fullRead;
        member.fullRead = false;
        member.followupPush = undefined;
        member.dirty = 0;
        member.restockPending = false;
        let started;
        const result = await issue(member,'refresh',due,minute,()=>{
            started = now();
            if (trace) trace.write(started,restock);
            countAll(started);
            if (restock) {
                countInitial(started);
                record(started-member.initialPush,pushToStart);
            } else countLater(started);
        },stockOnly);
        if (result) {
            const {finished,stock} = result;
            const latency = Math.max(0,finished-due);
            record(latency,refreshTimes,minute.refresh,restock ? firstReads : laterReads);
            if (precise) record(finished-firstChange,updates);
            catalog.covered += events;
            if (finished>=deadline) catalog.tail++;
            if (restock) {
                // A late completion misses the pre-order gate but is still a latency sample.
                if (finished<begin+10000) catalog.initial++;
                if (started!==undefined) record(finished-started,startToRead);
                record(finished-changeStart,restockToRead);
                if (stock) record(finished-changeStart,restockToStock);
            }
            if (worker) {
                if (afterOrder!==undefined) followups.mark(member.index,afterOrder);
            } else if (afterOrder && member.followup!==afterOrder) {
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

// Rounding is monotonic. Counting at the existing 0.01 ms report precision
// gives the same nearest ranks without retaining and sorting millions of doubles.
function histogram() {
    return {count:0, blocks:[]};
}

function record(ms, ...series) {
    const tick = Math.round(Number(ms.toFixed(2))*100);
    const block = Math.floor(tick/1000);
    for (const sample of series) {
        const bins = sample.blocks[block] ??= new Uint32Array(1000); // allocate only observed 10 ms bands
        bins[tick%1000]++;
        sample.count++;
    }
}

function stats({count,blocks}) {
    const result = {count,p50:null,p95:null,p99:null};
    let total = 0;
    for (let block=0;block<blocks.length;block++) {
        const bins = blocks[block];
        if (!bins) continue;
        for (let i=0;i<bins.length;i++) {
            if (!bins[i]) continue;
            total += bins[i];
            const value = (block*1000+i)/100;
            if (total>=count*.5) result.p50 ??= value;
            if (total>=count*.95) result.p95 ??= value;
            if (total>=count*.99) {
                result.p99 = value;
                return result;
            }
        }
    }
    return result;
}

function withinLimits(metric) {
    return metric.count>0 && metric.p95<=300 && metric.p99<=1000;
}

function summarize(period) {
    const base = stats(period.base), refresh = stats(period.refresh);
    const required = precise ? audience.followup.size : users;
    const passed = base.count===users*6 && withinLimits(base) &&
        period.confirmed===users/20 && period.added===users/5 &&
        (!streams || period.notifications===users*.3) &&
        (!storefront || (period.followup===required && refresh.count===period.batches && withinLimits(refresh)));
    if (!passed) fail('minute-'+period.minute,'target');
    return {...period,base,refresh,passed};
}

const series = {baseTimes,refreshTimes,firstReads,laterReads,pushes,pushToStart,startToRead,
    restockToRead,restockToStock,updates};
async function coordinate() {
    const {mergeHistogram} = pool;
    const load = await pool.coordinate({config,n:workers,warm,splitSetup,resources,
        onStart:at=>{begin = at;},
        report:event=>{
            if (event.accounts) accounts = event.accounts;
            report(event);
        },
        write:(at,initial)=>{
            countAll(at);
            if (initial) countInitial(at);
            else countLater(at);
        }
    });
    peak = load.peak;
    let elapsed = 0, mismatches = 0;
    for (const part of load.results) {
        for (const key of Object.keys(series)) mergeHistogram(series[key],part.series[key]);
        for (const [name,times] of part.timings) {
            if (!timings.has(name)) timings.set(name,histogram());
            mergeHistogram(timings.get(name),times);
        }
        for (const key of Object.keys(catalog)) catalog[key] += part.catalog[key];
        if (precise) for (const key of Object.keys(changes)) changes[key] += part.changes[key];
        for (const [key,count] of Object.entries(part.failures)) failures[key] = (failures[key]||0)+count;
        part.minutes.forEach((minute,index)=>{
            const total = minutes[index];
            mergeHistogram(total.base,minute.base);
            mergeHistogram(total.refresh,minute.refresh);
            for (const key of ['batches','confirmed','added','notifications','followup'])
                total[key] += minute[key];
        });
        errors += part.errors;
        confirmed += part.confirmed;
        for (const id of part.groups) groups.add(id);
        for (const id of part.orderIds) orderIds.add(id);
        receiptProofs.push(...part.receiptProofs);
        ready += part.ready;
        pulse += part.pulse;
        disconnected += part.disconnected;
        if (part.firstStreamFailure && (!firstStreamFailure || part.firstStreamFailure.at<firstStreamFailure.at))
            firstStreamFailure = part.firstStreamFailure;
        notifications += part.notifications;
        mismatches += part.mismatches;
        minFree = Math.min(minFree,part.minFree);
        elapsed = Math.max(elapsed,part.elapsed);
    }
    if (groups.size!==receiptProofs.length || orderIds.size!==receiptProofs.length)
        fail('order','invalid-response');
    if (streams) report({ready,pulse,disconnected,notifications,mismatches,minFree,streamError:firstStreamFailure?.error});
    finish(elapsed);
}

async function run() {
    check(allowedHost(host) && [1,2,4].includes(workers) && baseSockets>=workers && baseLimit>=workers &&
        (config.isolate===undefined || typeof config.isolate==='boolean') &&
        (!isolate || (storefront && host!=='127.0.0.1')) &&
        (warmMode==='0' || (warm && storefront && workers===2)) &&
        (splitMode==='0' || (splitSetup && host!=='127.0.0.1' && storefront && workers===2)) &&
        Number.isInteger(port) && port>=1024 && port<=65535 && port!==8080 &&
        Number.isInteger(users) && users>=20 && users<=10000 && users%20===0 && rps===users/10 &&
        typeof streams==='boolean' && typeof storefront==='boolean' &&
        validId(productId) && typeof keyword==='string' && keyword.length>0 &&
        Array.isArray(ids) && ids.length>=100 && ids.every(validId) &&
        (config.precise===undefined || typeof config.precise==='boolean') &&
        (!precise || (storefront && ids.length===1002 && new Set(ids).size===ids.length && ids.includes(productId))) &&
        (seconds===60 || (storefront && [180,900,1800].includes(seconds))) &&
        (stagger==='legacy' || stagger==='candidate') &&
        (!storefront || (streams && ids.includes(triggerId) && triggerId!==productId &&
            Array.isArray(categoryIds) && categoryIds.every(validId))));
    if (storefront) audience = driver.catalogAudience(config,worker?.rank,workers);
    const repeats = seconds/60;
    for (let minute=1;minute<=repeats;minute++) {
        orderTimes.push(Infinity);
        minutes.push({minute,base:histogram(),refresh:histogram(),batches:0,
            confirmed:0,added:0,notifications:0,followup:0});
    }
    if (pool && !worker) return coordinate();
    if (isolate && process.env?.GOUGO_DIAGNOSTICS) await openJournal(process.env.GOUGO_DIAGNOSTICS);
    const start = now();
    const release = await prepare();
    if (!worker) report({accounts,setup_seconds:+((now()-start)/1000).toFixed(2)});
    if (streams && !worker) await subscribeAll();
    const planned = users*6*repeats;
    if (worker) {
        ({begin} = await waitForStart(release?.first));
        if (storefront) {
            process.once('message',msg=>{
                changeStart = msg.changeStart;
                process.send({type:'armed'});
            });
            followups = pool.coverage(users,repeats,begin);
        }
    } else begin = now();
    deadline = begin+seconds*1000;
    let probe = 0, local = 0;
    let cursor = 0;
    while (cursor < planned) {
        // A ready connection can disappear while another shard is still opening.
        if (cursor===0 && firstStreamFailure) throw new Error(firstStreamFailure.error);
        if (now()-begin>=probe) { resources(); trace?.flush(); probe+=500; }
        if (!worker && storefront && changeStart===undefined && now()-begin>=2000) {
            changeStart = now();
            report({phase:'change',at_ms:+(changeStart-begin).toFixed(2)});
        }
        const end = Math.min(planned, Math.floor((now()-begin)*rps/1000)+1);
        for (;cursor<end;cursor++) {
            const i = cursor%users;
            if (worker && pool.owner(i,workers)!==worker.rank) continue;
            const member = members[local++%members.length], due = begin+cursor*1000/rps;
            const cycle = Math.floor(cursor/users);
            const name = action(member,cycle%6,i);
            issue(member,name,due,minutes[Math.floor(cycle/6)]);
        }
        await sleep(1);
    }
    while (active || now()<deadline) await sleep(10);
    let mismatches = 0;
    if (streams) {
        const limit = now()+15000;
        const expected = members.reduce((n,m)=>n+(m.kind===0 ? 2 : m.kind<=4 ? 1 : 0),0)*repeats;
        const orders = followups && (await worker.barrier('orders',{times:orderTimes})).times;
        let lastCovered = -1;
        function missing() {
            if (!storefront) return false;
            if (followups && lastCovered!==catalog.covered) {
                lastCovered = catalog.covered;
                catalog.followup = 0;
                followups.totals(orders).forEach((count,i)=>{
                    minutes[i].followup = count;
                    catalog.followup += count;
                });
            }
            return catalog.followup<(precise ? audience.followup.size : members.length)*repeats ||
                (precise && finalReaders.size<audience.followup.size);
        }
        while ((missing() || notifications<expected || catalog.pending)
               && now()<limit) {
            resources();
            await sleep(20);
        }
        mismatches = members.filter(m=>m.orders!==(m.kind===0?2*repeats:0) ||
            m.cart!==(m.kind>=1 && m.kind<=4?repeats:0) || m.waiting).length;
        if (!worker) report({ready,pulse,disconnected,notifications,mismatches,minFree,streamError:firstStreamFailure?.error});
        if (pulse!==members.length || disconnected || mismatches) errors++;
    }
    const elapsed = (now()-begin)/1000;
    if (precise) changes.finalStockReaders = finalReaders.size;
    if (journal) {
        await closeJournal();
        if (journal.errored) throw new Error('diagnostics-failed');
    }
    if (worker) {
        trace.flush();
        return worker.done({type:'result',result:{elapsed,series,timings,catalog,changes,minutes,groups,orderIds,
            errors,failures,confirmed,receiptProofs,ready,pulse,disconnected,firstStreamFailure,
            notifications,mismatches,minFree}});
    }
    finish(elapsed);
}

function finish(elapsed) {
    const repeats = seconds/60, planned = users*6*repeats;
    const extra = isolate ? {isolated:true} : {};
    if (storefront) {
        const refresh = stats(refreshTimes);
        Object.assign(extra,{stagger,catalog,push:stats(pushes),refresh,
            pushToStart:stats(pushToStart),startToRead:stats(startToRead),refreshStarts,refreshPeak1s,
            restockToRead:stats(restockToRead),restockToStock:stats(restockToStock),
            initialRefresh:stats(firstReads),laterRefresh:stats(laterReads)});
        const initialRequired = precise ? audience.initial.size : users;
        const followupRequired = precise ? audience.followup.size : users;
        if (precise) {
            extra.precise = {initialRequired,followupRequired,...changes,updateMs:stats(updates)};
            if (!changes.skipped || !followupRequired || restockToStock.count!==initialRequired ||
                changes.restockRecipients!==users || changes.finalStockReaders!==followupRequired ||
                changes.received!==changes.skipped+catalog.events || updates.count!==refresh.count) errors++;
        }
        if (pushes.count!==initialRequired || catalog.initial!==initialRequired ||
            catalog.followup!==followupRequired*repeats || pushToStart.count!==initialRequired ||
            startToRead.count!==initialRequired || refreshStarts.all!==catalog.batches ||
            !restockToStock.count || catalog.pending || catalog.covered!==catalog.events ||
            refresh.count!==catalog.batches || !withinLimits(refresh)) errors++;
    }
    const overall = stats(baseTimes);
    for (const [name,times] of timings) report({name,...stats(times)});
    const breakdown = minutes.map(summarize);
    const passed = !errors && overall.count===planned && confirmed===users/20*repeats &&
        groups.size===confirmed && withinLimits(overall);
    report({workers,sockets,limit,accounts,planned,peak,overall,errors,failures,confirmed,receiptProofs,minutes:breakdown,...extra,
            elapsed_seconds:+elapsed.toFixed(3),passed});
    if (!passed) process.exitCode=1;
}
run().catch(e=>{
    const error = reason(e);
    const event = {error,accounts:e.accounts??accounts,passed:false};
    if (error.startsWith('sse-')) {
        const sample = worker || !pool ? {ready,disconnected,attempted,expected:members.length,minFree} : e;
        Object.assign(event,{readyScope:pool ? 'worker' : 'all',ready:sample.ready,disconnected:sample.disconnected,
            attempted:sample.attempted,expected:sample.expected,minFree:sample.minFree});
    }
    if (error==='free-memory-under-320-MiB') {
        event.minFree = e.minFree??minFree;
        event.elapsed_seconds = e.elapsed_seconds??(begin===undefined || begin>now() ? null : +((now()-begin)/1000).toFixed(3));
    }
    if (worker) worker.done({type:'error',...event});
    else report(event);
    process.exitCode = 1;
}).finally(()=>{
    if (storefront) for (const m of members) clearTimeout(m?.timer);
    subscriptions.destroy();
    basePool.agent.destroy();
    if (isolate) refreshPool.agent.destroy();
    return closeJournal();
});
