// Local driver for capacity.py. No external dependencies or remote targets.
'use strict';
const http = require('node:http');
const os = require('node:os');
const {performance} = require('node:perf_hooks');
const {setTimeout: sleep} = require('node:timers/promises');
const config = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const {port, ids, keyword, users, seconds, rps, streams, burst, combined, categoryIds} = config;
const report = record => console.log(JSON.stringify(record));
const clock = () => performance.now();
const percent = (values, p) => values.length ? +values[Math.ceil(values.length * p) - 1].toFixed(2) : null;
const agent = new http.Agent({keepAlive:true, maxSockets:256, maxFreeSockets:128});
const eventAgent = new http.Agent({keepAlive:true, maxSockets:users, maxFreeSockets:1});
const sockets = new Set();
const options = {host:'127.0.0.1',port};
const latencies = [], pushes = [], refreshTimes = [], perSecond = new Map();
let ready = 0, heartbeats = 0, disconnected = 0, changeStart, stopping = false;
let queued = 0, done = 0, dropped = 0, wrong = 0, transport = 0, peak = 0;
let minFree = Infinity, peakNode = 0, readsStart, eventReads = 0;
const seen = new Set();
const pages = Math.ceil(ids.length / 24);
const prefix = '/products/page?keyword=' + encodeURIComponent(keyword) + '&page=';
function resources() {
    minFree = Math.min(minFree, Math.round(os.freemem()/1048576));
    peakNode = Math.max(peakNode, Math.ceil(process.memoryUsage.rss()/1048576));
    if (minFree < 320) throw new Error('Host free memory under 320 MiB');
}
function request(type, index, due, user) {
    if (queued >= 512) { dropped++; return; }
    queued++;
    peak = Math.max(peak,queued);
    const includeCategories = combined && user === undefined;
    const path = type === 'page' ? prefix + index + (includeCategories ? '&includeCategories=true' : '')
        : type === 'detail' ? '/products/' + index : '/products/categories';
    const req = http.get({...options, path,agent}, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => {body += chunk;});
        res.on('error', () => finish('network'));
        res.on('end', () => {
            if (res.statusCode !== 200) return finish('network');
            try {
                const data = JSON.parse(body);
                let valid;
                if (type === 'detail') valid = data.productId === index && data.productName.startsWith(keyword);
                if (type === 'categories') valid = data.length === categoryIds.length &&
                    data.every((c,i) => c.categoryId === categoryIds[i]);
                if (type === 'page') {
                    const offset = (index - 1) * 24;
                    valid = data.total === ids.length && data.page === index && data.pageSize === 24 &&
                        data.items.length === Math.min(24,ids.length-offset) &&
                        data.items.every((p,i) => p.productId === ids[offset+i]);
                    if (includeCategories) valid &&= data.categories.length === categoryIds.length &&
                        data.categories.every((c,i) => c.categoryId === categoryIds[i]);
                }
                finish(valid ? null : 'wrong');
            } catch { finish('wrong'); }
        });
    });
    let finished = false;
    const timeout = setTimeout(() => req.destroy(new Error('timeout')), 4500);
    function finish(error) {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        queued--;
        if (error === 'wrong') wrong++;
        else if (error) transport++;
        else {
            const end = clock();
            latencies.push(end-due);
            const slot = Math.floor((end-readsStart)/1000);
            perSecond.set(slot,(perSecond.get(slot)||0)+1);
            if (user === undefined) refreshTimes.push(end-due);
            if (user !== undefined) seen.add(user);
            done++;
        }
    }
    req.on('error', () => finish('network'));
}
function subscribe(index) {
    let opened = false, pulse = false, notified = false, closed = false, tail = '';
    const req = http.get({...options, path:'/api/events?scope=catalog',agent:eventAgent}, res => {
        if (res.statusCode !== 200 || !res.headers['content-type']?.includes('text/event-stream')) {
            return req.destroy();
        }
        res.setEncoding('utf8');
        res.on('error', close);
        res.on('close', close);
        res.on('data', chunk => {
            const events = (tail+chunk).split(/\r?\n\r?\n/);
            tail = events.pop();
            for (const event of events) {
                if (!opened && event.includes('event:ready')) { opened = true; ready++; }
                if (opened && !pulse && event.includes('keepalive')) { pulse = true; heartbeats++; }
                if (changeStart && !notified && event.includes('event:change') && event.includes('catalog')) {
                    notified = true;
                    pushes.push(clock()-changeStart);
                    if (burst) {
                        // Stagger a page + category reread, mirroring an open catalog tab.
                        const delay = 120 + (index*1379 % 2800);
                        const due = clock()+delay;
                        setTimeout(() => {
                            request('page', index%pages+1, due);
                            if (!combined) request('categories', 0, due);
                            eventReads += combined ? 1 : 2;
                        }, delay);
                    }
                }
            }
        });
    });
    function close() {
        if (closed) return;
        closed = true;
        sockets.delete(req);
        if (!stopping) disconnected++;
    }
    sockets.add(req);
    req.on('error', close);
}
async function run() {
    if (streams) {
        for (let i=0; i<users; i+=100) {
            resources();
            if (disconnected) throw new Error('Connection lost during ramp');
            for (let j=i; j<Math.min(users,i+100); j++) subscribe(j);
            await sleep(150);
            if ((i+100)%2000 === 0) report({ramp:i+100,ready,minFree});
        }
        const deadline = clock()+7000;
        while (!disconnected && ready<users && clock()<deadline) await sleep(100);
        if (ready !== users || disconnected) throw new Error('SSE handshake target missed');
    }
    report({phase:'ready',ready});
    // Open-loop. Count delayed scheduling in response times and never retry a failed slot.
    readsStart = clock();
    let next = 0, probe = 0;
    const planned = seconds*rps;
    while (next < planned) {
        const elapsed = clock()-readsStart;
        if (elapsed >= probe) { resources(); probe += 500; }
        if (streams && changeStart === undefined && elapsed >= seconds*400) {
            changeStart = clock();
            report({phase:'change'});
        }
        const to = Math.min(planned,Math.floor(elapsed*rps/1000)+1);
        for (;next<to;next++) {
            const user = next%users;
            const due = readsStart + next*1000/rps;
            const cycle = Math.floor(next/users);
            const p = (user + cycle*3)%10;
            if (p<5) request('page',1+((Math.floor(user/10)+p+cycle)%pages),due,user);
            else if (p<8) request('detail',ids[(Math.floor(user/10)+p+cycle)%100],due,user);
            else request('categories',0,due,user);
        }
        await sleep(1);
    }
    while (queued) await sleep(10);
    const duration = Math.max(seconds,(clock()-readsStart)/1000);
    const extra = burst ? (combined ? users : 2*users) : 0;
    if (streams) {
        const end = clock()+18000;
        while ((heartbeats<users || pushes.length<users || eventReads<extra || queued) &&
            !disconnected && clock()<end) { resources(); await sleep(100); }
    }
    const elapsed = Math.max(duration,(clock()-readsStart)/1000);
    latencies.sort((a,b)=>a-b);
    refreshTimes.sort((a,b)=>a-b);
    pushes.sort((a,b)=>a-b);
    const p95 = percent(latencies,.95), p99 = percent(latencies,.99);
    const passed = done >= (planned+extra)*.999 && !wrong && p95<=300 && p99<=1000 &&
        (!burst || (refreshTimes.length >= extra*.999 && percent(refreshTimes,.99)<=1000)) &&
        seen.size === Math.min(planned, users) && (!streams ||
        (ready === users && !disconnected && heartbeats === users && pushes.length===users && eventReads===extra));
    report({users,seconds,rps,planned,seen:seen.size,done,dropped,wrong,transport,peak,
        p50_ms:percent(latencies,.5),p95_ms:p95,p99_ms:p99,
        completed_per_s:+(done/elapsed).toFixed(1), max_one_second:Math.max(0,...perSecond.values()),
        ready,heartbeats,notified:pushes.length,disconnected,push_p99_ms:percent(pushes,.99),
        eventReads,refresh_p99_ms:percent(refreshTimes,.99),minFree,peakNode,passed});
    if (!passed) process.exitCode = 1;
}
run().catch(e => {
    report({error:e.message,ready,disconnected,heartbeats,minFree,peakNode,passed:false});
    process.exitCode = 1;
}).finally(() => {
    stopping = true;
    for (const request of sockets) request.destroy();
    eventAgent.destroy();
    agent.destroy();
});
