'use strict';
// Internal to customer_load.cjs. No worker writes to capacity.py's stdout.
const {fork} = require('node:child_process');
const now = () => Number(process.hrtime.bigint())/1e6;
const share = (total,rank,n) => Math.floor(total/n)+(rank<total%n ? 1 : 0);

// Both plans open 100 streams per 150 ms globally. Only smooth the dual
// process 10k setup. No change to the timed base or refresh schedules.
function streamBatch(users,n) {
    return users===10000 && n===2 ? {size:10,delay:30} : {size:100/n,delay:150};
}

// Keep the original global time slots. Rotate owners so neither the buyer
// role (every 20th) nor an individual buy wave (every 80th) hits one process.
const owner = (i,n) => (i+Math.floor(i/20)+Math.floor(i/80))%n;

// This fixture stays in the same order while both changing items remain in stock.
// Derive recipients before any events arrive, using the same page as warm reads.
function catalogAudience({users,ids,triggerId,productId},rank,n) {
    const pages = new Map(ids.map((id,i)=>[id,Math.floor(i/24)+1]));
    const count = Math.ceil(ids.length/24), trigger = pages.get(triggerId), item = pages.get(productId);
    const page = index=>index===0 ? trigger : index%count+1;
    const initial = new Set(), followup = new Set();
    for (let i=0;i<users;i++) {
        if (rank!==undefined && owner(i,n)!==rank) continue;
        if (page(i)===trigger) initial.add(i);
        if (page(i)===item) followup.add(i);
    }
    return {page,pages,initial,followup};
}

// One aggregate per active second, with no identity, URL, request body or socket key.
function queueSamples(write) {
    let row;
    function flush() {
        if (row) write(row);
        row = undefined;
    }
    function bucket(ms) {
        const second = Math.floor(ms/1000);
        if (row?.second!==second) {
            flush();
            const empty = ()=>({peak:0,queued:0,dropped:{}});
            row = {second,base:empty(),refresh:empty()};
        }
        return row;
    }
    return {
        flush,
        request(ms,name,{active,agent},dropped=false) {
            const group = bucket(ms)[name==='refresh' ? 'refresh' : 'base'];
            group.peak = Math.max(group.peak,active);
            let queued = 0;
            for (const key in agent.requests) queued += agent.requests[key].length;
            group.queued = Math.max(group.queued,queued);
            if (dropped) {
                const time = Math.floor(ms);
                const drop = group.dropped[name] ??= {count:0,firstMs:time};
                drop.count++;
                drop.lastMs = time;
            }
        },
        stock(ms,qty) {
            const stock = bucket(ms).stock ??= {min:qty,max:qty};
            stock.min = Math.min(stock.min,qty);
            stock.max = Math.max(stock.max,qty);
        }
    };
}

function mergeHistogram(target,source) {
    target.count += source.count;
    source.blocks.forEach((bins,index)=>{
        if (!bins) return;
        if (!target.blocks[index]) target.blocks[index] = bins;
        else for (let i=0;i<bins.length;i++) target.blocks[index][i] += bins[i];
    });
}

// A worker may have no local buyer. Attribute a successful read by the time
// its last covered broadcast arrived, never by the later HTTP completion.
// The first possible order in minute m is at m*60s+10s. The actual first
// order can split this interval in two. Its first and last broadcasts suffice
// to determine whether this user was covered on either side of that split.
function coverage(users,repeats,begin) {
    const first = new Float64Array(users*repeats), last = new Float64Array(users*repeats);
    return {
        mark(index,at) {
            const minute = Math.min(repeats-1,Math.floor((at-begin-10000)/60000));
            if (minute<0) return;
            const pos = minute*users+index;
            first[pos] ||= at;
            last[pos] = at;
        },
        totals(orders) {
            const totals = Array(repeats).fill(0);
            for (let i=0;i<users;i++) {
                let covered = -1;
                for (let m=0;m<repeats;m++) {
                    const pos = m*users+i;
                    for (const time of [first[pos],last[pos]]) {
                        if (!time) continue;
                        let period = m;
                        while (period>=0 && time<orders[period]) period--;
                        if (period>covered) { totals[period]++; covered=period; }
                    }
                }
            }
            return totals;
        }
    };
}

// Send compact, monotonic batches, not an IPC message per request. The
// coordinator merges while the run is live instead of retaining all samples.
const ENTER=1, LEAVE=2, INITIAL=3, LATER=4;
function recorder() {
    const times = new Float64Array(4096), codes = new Uint8Array(times.length);
    let pos = 0;
    function flush() {
        if (pos) process.send({type:'trace',times:times.slice(0,pos),codes:codes.slice(0,pos)});
        pos = 0;
    }
    function add(at,code) {
        times[pos] = at;
        codes[pos++] = code;
        if (pos===times.length) flush();
    }
    return {flush,enter:()=>add(now(),ENTER),leave:()=>add(now(),LEAVE),
        write:(at,initial)=>add(at,initial ? INITIAL : LATER)};
}

function timeline(n,write) {
    const queues = Array.from({length:n},()=>[]);
    let active = 0, peak = 0;
    function drain(final) {
        for (;;) {
            let next, selected;
            for (const queue of queues) {
                const head = queue[0];
                if (!head) {
                    if (!final) return;
                } else if (!next || head.times[head.pos]<next.times[next.pos]) {
                    next = head;
                    selected = queue;
                }
            }
            if (!next) return;
            const {times,codes,pos} = next;
            if (codes[pos]===ENTER) peak = Math.max(peak,++active);
            else if (codes[pos]===LEAVE) active--;
            else write(times[pos],codes[pos]===INITIAL);
            if (++next.pos===times.length) selected.shift();
        }
    }
    return {
        accept(rank,batch) {
            queues[rank].push({...batch,pos:0});
            drain(false);
        },
        finish() {
            drain(true);
            if (active) throw new Error('invalid-response');
            return peak;
        }
    };
}

// All barriers are fail-closed. In particular, never start the timed window
// until every distinct account and every subscribed connection is ready.
function coordinate({config,n,warm,splitSetup,report,write,resources,onStart}) {
    const start = now(), clock = timeline(n,write), children = [];
    const prepared = [], subscribed = [], orders = [], results = [];
    const totals = Array(n).fill(0);
    const setup = {accounts:config.users}, warmed = new Set(), drained = new Set();
    let warmStart, waitingFirst = false;
    const armed = new Set(), duration = (config.seconds??60)*1000;
    let change, changeStart, guard, watchdog, begin, stopped = false, exited = 0;
    return new Promise((resolve,reject)=>{
        function watch(ms) {
            clearTimeout(watchdog);
            watchdog = setTimeout(()=>abort(new Error('worker-timeout')),ms);
        }
        function close() {
            stopped = true;
            clearInterval(guard);
            clearTimeout(change);
            clearTimeout(watchdog);
        }
        function abort(e) {
            if (stopped) return;
            close();
            for (const child of children) child.kill();
            e.accounts = totals.reduce((a,b)=>a+b);
            reject(e);
        }
        function broadcast(data) {
            for (const child of children) child.send(data);
        }
        function registered() {
            setup.setup_seconds = +((now()-start)/1000).toFixed(2);
            if (!warm) return subscribe();
            warmStart = now();
            setup.warmProfiles = setup.warmPages = 0;
            watch(180000);
            broadcast({});
        }
        function subscribe() {
            report(setup);
            watch(60000); // 100 global SSE handshakes per 150 ms plus readiness checks.
            // Rank zero owns user zero. Keep its peer behind the existing
            // setup barrier until the first real stream receives ready.
            waitingFirst = n===2 && config.storefront && config.streams;
            if (waitingFirst) children[0].send({first:true});
            else broadcast({});
        }
        function handle(rank,msg) {
            switch (msg.type) {
                case 'error':
                    totals[rank] = msg.accounts;
                    return abort(Object.assign(new Error(msg.error),msg,{code:msg.error}));
                case 'trace': return clock.accept(rank,msg);
                case 'accounts':
                    totals[rank] = msg.accounts;
                    return report({accounts:totals.reduce((a,b)=>a+b)});
                case 'prepared': {
                    totals[rank] = msg.ids.length;
                    prepared.push(msg);
                    if (prepared.length<n) return;
                    const ids = prepared.flatMap(m=>m.ids), cookies = prepared.flatMap(m=>m.cookies);
                    if (ids.length!==config.users || new Set(ids).size!==config.users ||
                        new Set(cookies).size!==config.users) throw new Error('invalid-response');
                    if (!splitSetup) return registered();
                    // Stop both keep-alive loops before releasing either shard.
                    setup.keepAliveProfiles = 0;
                    return broadcast({});
                }
                case 'drained':
                    if (!splitSetup || prepared.length!==n || drained.has(rank) ||
                        !Number.isSafeInteger(msg.keepAliveProfiles) || msg.keepAliveProfiles<0)
                        throw new Error('invalid-response');
                    drained.add(rank);
                    setup.keepAliveProfiles += msg.keepAliveProfiles;
                    if (drained.size===n) registered();
                    return;
                case 'warmed': {
                    if (!warm || warmStart===undefined || warmed.has(rank) ||
                        msg.warmProfiles!==totals[rank] || msg.warmPages!==totals[rank])
                        throw new Error('invalid-response');
                    warmed.add(rank);
                    setup.warmProfiles += msg.warmProfiles;
                    setup.warmPages += msg.warmPages;
                    if (warmed.size===n) {
                        setup.warmSeconds = +((now()-warmStart)/1000).toFixed(3);
                        subscribe();
                    }
                    return;
                }
                case 'firstReady':
                    if (!waitingFirst || rank!==0 || msg.ready!==1 || msg.attempted!==1 || msg.disconnected!==0)
                        throw new Error('invalid-response');
                    waitingFirst = false;
                    return broadcast({});
                case 'subscribed': {
                    if (waitingFirst || (warm && warmed.size!==n)) throw new Error('invalid-response');
                    subscribed.push(msg);
                    if (subscribed.length<n) return;
                    if (config.streams) {
                        const ready = subscribed.reduce((s,m)=>s+m.ready,0);
                        const disconnected = subscribed.reduce((s,m)=>s+m.disconnected,0);
                        report({ready,disconnected,minFree:Math.min(...subscribed.map(m=>m.minFree))});
                        if (ready!==config.users || disconnected) throw new Error('invalid-response');
                    }
                    begin = now()+250;
                    onStart(begin);
                    watch(config.storefront ? 10000 : duration+60000);
                    broadcast({begin});
                    if (config.storefront) change = setTimeout(()=>{
                        changeStart = now();
                        broadcast({changeStart});
                    },2250);
                    return;
                }
                case 'armed':
                    if (changeStart===undefined || armed.has(rank)) throw new Error('invalid-response');
                    armed.add(rank);
                    if (armed.size===n) {
                        watch(duration+60000); // Includes request timeout, late reads and IPC drain.
                        // Workers measure restockToRead from the broadcast, before this barrier.
                        report({phase:'change',at_ms:+(changeStart-begin).toFixed(2)});
                    }
                    return;
                case 'orders':
                    orders.push(msg.times);
                    if (orders.length===n) broadcast({times:msg.times.map((_,i)=>Math.min(...orders.map(a=>a[i])))});
                    return;
                case 'result':
                    results[rank] = msg.result;
                    children[rank].send({ack:'result'});
                    return;
                default: throw new Error('invalid-response');
            }
        }
        // Registration can include thousands of password hashes. It has a
        // separate budget so it never consumes the timed workload window.
        watch(splitSetup ? 3600000 : 900000);
        guard = setInterval(()=>{try { resources(); } catch (e) { abort(e); }},500);
        try {
            for (let rank=0;rank<n;rank++) {
                const child = fork(__filename,[],{serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']});
                children.push(child);
                child.on('error',abort);
                child.on('message',msg=>{
                    if (!stopped) try { handle(rank,msg); } catch (e) { abort(e); }
                });
                child.on('exit',code=>{
                    if (stopped) return;
                    if (code!==0 || !results[rank]) return abort(new Error('worker-exit'));
                    if (++exited===n) {
                        close();
                        try { resolve({results,peak:clock.finish()}); } catch (e) { reject(e); }
                    }
                });
                child.send({rank,config});
            }
        } catch (e) { abort(e); }
    });
}

module.exports = {now,owner,share,streamBatch,catalogAudience,queueSamples,coverage,recorder,timeline,mergeHistogram,coordinate};
if (require.main===module) {
    // capacity.py can kill the coordinator on failure. No orphan may continue
    // issuing requests when that private IPC pipe disappears.
    const orphan = ()=>process.exit(1);
    process.once('disconnect',orphan);
    process.once('message',({rank,config})=>{
        module.exports.worker = {
            rank,config,
            barrier(type,data) {
                return new Promise(resolve=>{
                    process.once('message',resolve);
                    process.send({type,...data});
                });
            },
            done(message) {
                // The pipe write callback is not a receipt. Keep the IPC
                // channel open until the coordinator has decoded the result.
                if (message.type==='result') process.once('message',msg=>{
                    if (msg.ack!=='result') return orphan();
                    process.removeListener('disconnect',orphan);
                    process.disconnect();
                });
                process.send(message);
            }
        };
        require('./customer_load.cjs');
    });
}
