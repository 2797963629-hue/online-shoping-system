'use strict';
const assert = require('node:assert/strict');
const {test} = require('node:test');
const {readFileSync} = require('node:fs');
const vm = require('node:vm');
const {join} = require('node:path');
const driver = readFileSync(join(__dirname,'customer_load.cjs'),'utf8');
const config = {port:18121,users:20,rps:2,productId:2000,keyword:'sample',
    ids:Array.from({length:100},(_,i)=>i+1),streams:false,storefront:false};

// Fail at the very first registration. No network, regardless of the input address.
async function firstRequest(appHost,env={}) {
    const requests = [], events = [];
    const http = {
        Agent:class { constructor(options) { Object.assign(this,options); } destroy() {} },
        request({host,agent}) {
            requests.push({host,maxSockets:agent.maxSockets});
            throw new Error();
        }
    };
    const modules = {'node:http':http,'node:fs':{readFileSync:()=>JSON.stringify({...config,appHost})}};
    await vm.runInNewContext(driver,{process:{env},console:{log:s=>events.push(JSON.parse(s))},
        require:key=>modules[key]??require(key)});
    assert.equal(events.at(-1).passed,false);
    return requests[0];
}

test('registration honors the private application address and socket budget',async ()=>{
    assert.deepEqual(await firstRequest(),{host:'127.0.0.1',maxSockets:192});
    for (const host of ['127.0.0.1','10.1.2.3','172.16.1.1','172.31.2.3','192.168.0.3'])
        assert.deepEqual(await firstRequest(host,{GOUGO_LOAD_SOCKETS:'512'}),{host,maxSockets:512});
});

test('invalid addresses and budgets stop before registration',async ()=>{
    for (const host of [null,'','localhost','10.1.2.256','127.1','172.15.1.1','172.32.1.1',
        '192.169.0.1','192.168.001.3','8.8.8.8','0.0.0.0','10.0.0.1:8000','10.0.0.1\n'])
        assert.equal(await firstRequest(host),undefined,String(host));
    for (const env of [{GOUGO_LOAD_WORKERS:'3'},{GOUGO_LOAD_WORKERS:'2',GOUGO_LOAD_LIMIT:'1'},
        {GOUGO_LOAD_WORKERS:'4',GOUGO_LOAD_SOCKETS:'3'},{GOUGO_LOAD_SOCKETS:'0'},
        {GOUGO_LOAD_LIMIT:'-1'},{GOUGO_LOAD_LIMIT:'4.5'},{GOUGO_LOAD_LIMIT:''}])
        assert.equal(await firstRequest(undefined,env),undefined,JSON.stringify(env));
});
