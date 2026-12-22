'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Duplex} = require('node:stream');
const net = require('node:net');
const {spawnSync} = require('node:child_process');
const {join} = require('node:path');
const {run} = require('./hot_burst.cjs');

function input(count) {
    return {isolated:true, port:18213, customers:Array.from({length:count}, (_,i)=>({
        cookie:'SESSION=secret-'+i,
        payload:JSON.stringify({expectedUserId:i+1, requestId:'unique-'+i, productId:42,
            addressId:30+i, revision:1, quantity:1, confirmedPrice:2.5})
    }))};
}

// Real HTTP writer and parser on memory-only duplexes. A new TCP connection is a test failure.
function transport(t, replies) {
    t.mock.method(net.Socket.prototype, 'connect', ()=>assert.fail('unexpected socket'));
    const sockets = [], writes = [], targets = [];
    function connect(options) {
        const index = sockets.length, reply = replies[index];
        targets.push(options);
        const socket = new Duplex({
            read() {},
            write(chunk, encoding, done) {
                writes.push({index, data:chunk.toString(), connected:sockets.filter(s=>s.opened).length});
                done();
                if (reply === 'stall') return;
                setTimeout(()=>{
                    if (reply === 'reset') return socket.destroy(new Error('private'));
                    const [status, data] = reply;
                    const body = Buffer.from(data);
                    socket.push('HTTP/1.1 '+status+' Reply\r\nContent-Length: '+body.length+
                        '\r\nLocation: http://invalid.invalid\r\nConnection: close\r\n\r\n');
                    socket.push(body.subarray(0,12));
                    socket.push(body.subarray(12));
                    socket.push(null);
                }, index===0 ? 12 : 1);
            }
        });
        sockets.push(socket);
        queueMicrotask(()=>{
            if (reply === 'failed') return socket.destroy(new Error('private'));
            socket.opened = true;
            socket.emit('connect');
        });
        return socket;
    }
    return {connect,sockets,writes,targets};
}

test('rejects malformed or non-isolated input before connecting and never echoes it', async ()=>{
    let attempts = 0;
    const invalid = [{isolated:false},{port:8080},{port:80},{port:65536},{customers:[]},
        {customers:Array(10001).fill(input(1).customers[0])},
        {customers:[{...input(1).customers[0],cookie:'S=abc\r\nX: y'}]},
        {customers:[{...input(1).customers[0],payload:'x'}]}];
    for (const change of invalid) await assert.rejects(run({...input(1), ...change}, ()=>attempts++));
    assert.equal(attempts,0);
    const child = spawnSync(process.execPath,[join(__dirname,'hot_burst.cjs')],{input:'{"private":broken',encoding:'utf8'});
    assert.equal(child.status,1);
    assert.doesNotMatch(child.stderr+child.stdout,/private|broken/);
});

test('private mode sends to the given RFC 1918 origin only, without leaking it',async t=>{
    const env = transport(t,[[302,'private'],[500,'private'],[500,'private']]);
    for (const appHost of ['10.0.1.2','172.31.2.3','192.168.1.2']) {
        const result = await run({...input(1),appHost},env.connect);
        assert.equal(env.targets.at(-1).host,appHost);
        assert.ok(env.writes.at(-1).data.includes('\r\nHost: '+appHost+':18213\r\n'));
        assert.ok(!JSON.stringify(result).includes(appHost));
    }
    assert.equal(env.writes.length,3);
});

test('invalid private targets fail before opening any sockets',async ()=>{
    let attempts = 0;
    for (const appHost of [null,0,{},'', 'localhost','127.0.0.1','10.0.1.2:8081','10.0.00.1',
        '172.15.0.1','172.32.1.2','192.169.1.2','::1','http://10.1.2.3','8.8.8.8']) {
        await assert.rejects(run({...input(1),appHost},()=>{attempts++; throw new Error();}));
    }
    await assert.rejects(run({...input(1),port:3306},()=>{attempts++; throw new Error();}));
    assert.equal(attempts,0);
});

test('releases only after preconnecting, sends once, retains customer order and filters private fields',async t=>{
    const receipt = {orderId:3,groupId:2,quantity:1,productId:42,salePrice:2.5,orderAmount:2.5,payStatus:'UNPAID'};
    const detail = '热点测试abc123 库存不足，请调整数量。';
    const env = transport(t, [
        [200,JSON.stringify({...receipt,phone:'secret'})],
        [409,JSON.stringify({detail,token:'secret'})],
        [302,'secret'],[200,'unparseable'],[500,'secret']
    ]);
    const config = input(5);
    const output = await run(config,env.connect);
    assert.equal(output.preconnected,5);
    assert.equal(output.peakInFlight,5);
    assert.equal(env.writes.length,5);
    for (const {index,data,connected} of env.writes) {
        assert.equal(connected,5);
        assert.equal(env.targets[index].host,'127.0.0.1');
        assert.equal(env.targets[index].port,18213);
        assert.ok(data.startsWith('POST /api/orders HTTP/1.1\r\n'));
        assert.ok(data.includes('Cookie: '+config.customers[index].cookie+'\r\n'));
        assert.ok(data.endsWith(config.customers[index].payload));
    }
    assert.deepEqual(output.results.map(r=>r.status),[200,409,302,200,500]);
    assert.deepEqual(output.results.map(r=>r.body),[receipt,{detail},null,null,null]);
    assert.doesNotMatch(JSON.stringify(output),/secret|unparseable/);
    for (const r of output.results) {
        assert.ok(r.startMs>=0 && r.sentMs>=r.startMs && r.ms>=0);
        assert.ok(r.startMs+r.ms+0.001>=r.sentMs);
    }
    const sent = output.results.map(r=>r.sentMs);
    assert.equal(output.sendSpanMs,Math.max(...sent)-Math.min(...sent));
    assert.equal(output.launchSpanMs,output.results[4].startMs-output.results[0].startMs);
    assert.ok(env.sockets.every(s=>s.destroyed));
});

test('synchronous dial errors remain in their own slot and cannot interrupt cleanup',async t=>{
    const env = transport(t,[[409,'{"detail":"private"}']]);
    let attempts = 0;
    const result = await run(input(3),options=>{
        if (++attempts===1) throw Object.assign(new Error('private'),{code:'ETIMEDOUT'});
        if (attempts===2) throw new Error('private');
        return env.connect(options);
    });
    assert.deepEqual(result.results.map(r=>r.status),[408,0,409]);
    assert.equal(result.preconnected,1);
    assert.equal(result.peakInFlight,1);
    assert.equal(result.sendSpanMs,0);
    assert.equal(result.launchSpanMs,0);
    assert.equal(env.writes.length,1);
    assert.ok(env.sockets[0].destroyed);
    assert.doesNotMatch(JSON.stringify(result),/private/);
});

test('failed handshakes, stalled requests and resets do not trigger retries or phantom sends',async t=>{
    const env = transport(t,['failed','stall','reset']);
    const result = await run(input(3),env.connect,100);
    assert.equal(result.preconnected,2);
    assert.equal(result.peakInFlight,2);
    assert.deepEqual(result.results[0],{status:0,body:null,startMs:null,sentMs:null,ms:null});
    assert.deepEqual(result.results.map(r=>r.status),[0,408,0]);
    assert.equal(env.writes.length,2);
    assert.ok(env.sockets.every(s=>s.destroyed));
});
