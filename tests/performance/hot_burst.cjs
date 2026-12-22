'use strict';

// GG-037. Private pipe from hot_product.py. Never print request or response text.
const http = require('node:http');
const net = require('node:net');
const {performance} = require('node:perf_hooks');
const {setImmediate:yieldIO, setTimeout:sleep} = require('node:timers/promises');
const now = ()=>performance.now();

function validate({isolated,port,customers,appHost}) {
    if (appHost!==undefined) {
        if (typeof appHost!=='string' || !net.isIPv4(appHost)) throw new Error();
        const [a,b] = appHost.split('.').map(Number);
        if (!(a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168))) throw new Error();
    }
    if (isolated!==true || !Number.isInteger(port) || port<1024 || port>65535 || port===8080 || port===3306 ||
        !Array.isArray(customers) || !customers.length || customers.length>10000) throw new Error();
    const seen = new Set();
    for (const {cookie,payload} of customers) {
        if (typeof cookie!=='string' || cookie.length>4096 || !/^[\x21-\x7e]+=[\x21-\x7e]+$/.test(cookie) ||
            seen.has(cookie) || typeof payload!=='string' || payload.length>4096) throw new Error();
        seen.add(cookie);
        const order = JSON.parse(payload);
        if (!Number.isSafeInteger(order?.expectedUserId) || order.expectedUserId<1 ||
            typeof order.requestId!=='string' || !order.requestId || order.quantity!==1) throw new Error();
    }
}

function open(connect,host,port,deadline) {
    return new Promise(resolve=>{
        let socket;
        try { socket = connect({host,port,noDelay:true}); }
        catch (error) {
            resolve({failure:error.code==='ETIMEDOUT' ? 408 : 0});
            return;
        }
        const entry = {socket,failure:0};
        const timer = setTimeout(()=>{
            entry.failure = 408;
            socket.destroy();
            resolve(entry);
        },Math.min(5000,Math.max(0,deadline-now())));
        const settle = ()=>{clearTimeout(timer);resolve(entry);};
        socket.once('connect',settle);
        socket.once('close',settle);
        // The TCP peer can disappear while the other clients are still connecting.
        socket.on('error',error=>{
            if (error.code==='ETIMEDOUT') entry.failure = 408;
            socket.destroy();
            settle();
        });
    });
}

function filtered(status,raw) {
    let data;
    try { data = JSON.parse(raw); } catch { return null; }
    if (status===409 && typeof data?.detail==='string' &&
        /^热点测试[a-f0-9]{6} 库存不足，请调整数量。$/.test(data.detail)) return {detail:data.detail};
    if (status!==200 || data?.payStatus!=='UNPAID') return null;
    const receipt = {payStatus:'UNPAID'};
    for (const key of ['orderId','groupId','quantity','productId','salePrice','orderAmount']) {
        if (!Number.isFinite(data[key])) return null;
        receipt[key] = data[key];
    }
    return receipt;
}

function order(host,port,{cookie,payload},{socket,failure},gate,meters,timeout) {
    if (!socket || socket.destroyed || !socket.writable || !socket.readable) {
        return {status:failure,body:null,startMs:null,sentMs:null,ms:null};
    }
    return new Promise(resolve=>{
        const start = now();
        const startMs = start-gate;
        let req, sentMs = null, done = false;
        const limit = setTimeout(()=>complete(408),timeout);
        function complete(status,body=null) {
            if (done) return;
            done = true;
            clearTimeout(limit);
            if (sentMs!==null) meters.active--;
            resolve({status,body,startMs,sentMs,ms:now()-start});
            socket.destroy();
        }
        try {
            // Supplying createConnection bypasses the shared agent and reuses only this socket.
            req = http.request({host,port,path:'/api/orders',method:'POST',createConnection:()=>socket,
                headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),
                    Accept:'application/json, application/problem+json',Connection:'close',Cookie:cookie}},
            response=>{
                let raw = '';
                response.setEncoding('utf8');
                response.on('data',chunk=>{
                    if (raw.length+chunk.length>16384) complete(0);
                    else raw += chunk;
                });
                response.once('error',()=>complete(0));
                response.once('aborted',()=>complete(0));
                response.once('end',()=>{
                    if (!response.complete || sentMs===null) complete(0);
                    else complete(response.statusCode,filtered(response.statusCode,raw));
                });
            });
            req.once('finish',()=>{
                if (done) return;
                sentMs = now()-gate;
                meters.peak = Math.max(meters.peak,++meters.active);
            });
            req.once('error',e=>complete(e.code==='ETIMEDOUT'?408:0));
            req.once('close',()=>complete(0));
            req.end(payload);
        } catch { complete(0); }
    });
}

function span(results,key) {
    let low = Infinity, high = -Infinity;
    for (const r of results) if (r[key]!==null) {
        low = Math.min(low,r[key]);
        high = Math.max(high,r[key]);
    }
    return low===Infinity ? 0 : high-low;
}

async function run(config,connect=net.createConnection,timeout=30000) {
    validate(config);
    const {port,customers,appHost:host='127.0.0.1'} = config;
    const deadline = now()+20000;
    const opening = [];
    const meters = {active:0,peak:0};
    try {
        // Avoid a listen backlog spike; no preparatory HTTP traffic on these sockets.
        for (let i=0;i<customers.length;i++) {
            if (i && i%80===0) await sleep(100);
            if (now()>=deadline) {
                while (opening.length<customers.length) opening.push({failure:408});
                break;
            }
            opening.push(open(connect,host,port,deadline));
        }
        const ready = await Promise.all(opening);
        const preconnected = ready.filter(({socket:s})=>s && !s.destroyed && s.writable && s.readable).length;
        const requests = [], gate = now();
        for (let i=0;i<customers.length;i++) {
            // Service incoming responses during launch so a blocked JS loop cannot inflate concurrency.
            if (i && i%128===0) await yieldIO();
            requests.push(order(host,port,customers[i],ready[i],gate,meters,timeout));
        }
        const results = await Promise.all(requests);
        return {preconnected,peakInFlight:meters.peak,sendSpanMs:span(results,'sentMs'),
            launchSpanMs:span(results,'startMs'),results};
    } finally {
        for (const r of await Promise.allSettled(opening)) r.value?.socket?.destroy();
    }
}

module.exports = {run};

if (require.main===module) {
    (async ()=>{
        const data = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
        const report = await run(data);
        process.stdout.write(JSON.stringify(report)+'\n');
    })().catch(()=>{process.exitCode=1;});
}
