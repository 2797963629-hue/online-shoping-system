// 不启动应用或数据库。用可控的时钟和事件源覆盖共用订阅逻辑。
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {resolve} = require('node:path');
const script = readFileSync(resolve(__dirname,'../../src/main/resources/static/assets/js/common/ui.js'),'utf8');

function browser(supportsEvents = true, random = () => 0) {
    let now = 0, serial = 0;
    const timers = new Map(), sources = [];
    const window = new EventTarget(), document = new EventTarget(), navigator = {onLine:true};
    document.createElement = () => ({});
    document.querySelector = () => null;
    document.querySelectorAll = () => [];
    class Source extends EventTarget {
        constructor(url) { super(); this.url = url; sources.push(this); }
        close() { this.closed = true; }
        change(...topics) { this.signal({topics}); }
        signal(payload) {
            this.dispatchEvent(Object.assign(new Event('change'),{data:JSON.stringify(payload)}));
        }
    }
    if (supportsEvents) window.EventSource = Source;
    const gogo = vm.runInNewContext(script + '\nGogo', {
        window,document,navigator,EventSource:window.EventSource,AbortController,
        Math:Object.assign(Object.create(Math), {random}),
        setTimeout(fn,delay) { timers.set(++serial,{at:now+delay,fn}); return serial; },
        clearTimeout(id) { timers.delete(id); }
    });
    async function tick(ms) {
        const end = now + ms;
        while (timers.size) {
            const [id,next] = [...timers].sort((a,b) => a[1].at-b[1].at)[0];
            if (next.at > end) break;
            timers.delete(id);
            now = next.at;
            next.fn();
            await new Promise(setImmediate);
        }
        now = end;
    }
    return {gogo, sources, tick, timers,
        visible(value) {
            document.hidden = !value;
            document.dispatchEvent(new Event('visibilitychange'));
        },
        online(value) {
            navigator.onLine = value;
            window.dispatchEvent(new Event(value ? 'online' : 'offline'));
        }};
}

test('同批事件去重，读取途中到达的事件串行补读',async () => {
    const {gogo,sources,tick} = browser();
    const calls = [];
    let release;
    const stream = gogo.live('merchant',topics => {
        calls.push([...topics].sort());
        if (calls.length === 2) return new Promise(resolve => { release = resolve; });
    });
    const source = sources[0];
    assert.equal(source.url,'/api/events?scope=merchant');
    source.onopen();
    await tick(120);
    source.change('products','orders');
    source.change('products');
    await tick(120);
    source.change('shop');
    await tick(500);
    assert.deepEqual(calls,[['*'],['orders','products']]);
    release();
    await new Promise(setImmediate);
    await tick(120);
    assert.deepEqual(calls.at(-1),['shop']);
    stream.stop();
});

test('读取失败或草稿占用时保留主题，新消息无需等完重试间隔',async () => {
    const {gogo,sources,tick} = browser();
    const calls = [];
    const sub = gogo.live('customer',topics => {
        calls.push([...topics].sort());
        if (calls.length === 2) throw Error('网络中断');
        if (calls.length === 3) return false;
    });
    await tick(120);
    sources[0].change('orders');
    await tick(2120);
    sources[0].change('cart');
    await tick(120);
    assert.deepEqual(calls,[['*'],['orders'],['orders'],['cart','orders']]);
    sub.stop();
});

test('重连、返回前台和恢复网络均补读，旧连接及已退出页面不再收消息',async () => {
    const {gogo,sources,tick,visible,online,timers} = browser();
    const calls = [];
    const sub = gogo.live('admin',topics => calls.push([...topics]));
    sources[0].onopen();
    await tick(120);
    sources[0].onerror();
    await tick(1600);
    assert.equal(sources.length,2);
    sources[1].onopen();
    sources[0].change('orders');
    await tick(120);
    visible(false);
    assert.ok(sources[1].closed);
    await tick(100000);
    assert.equal(calls.length,3);
    visible(true);
    await tick(120);
    online(false);
    assert.ok(sources[2].closed);
    await tick(100000);
    online(true);
    await tick(120);
    assert.deepEqual(calls,Array(5).fill(['*']));
    sub.stop();
    visible(true);
    assert.ok(sources[3].closed);
    assert.equal(timers.size,0);
});

test('无长连接时以 10 秒、正常时以 90 秒为基础周期校准',async () => {
    for (const supported of [false,true]) {
        const {gogo,sources,tick} = browser(supported);
        let count = 0;
        const sub = gogo.live('catalog',() => ++count);
        sources[0]?.onopen();
        await tick(supported ? 90000 : 10000);
        assert.equal(count,1);
        await tick(120);
        assert.equal(count,2);
        sub.stop();
    }
});

test('公开目录分散回读，首条决定截止时间，连续广播不能无限延后',async () => {
    const {gogo,sources,tick} = browser(true,() => .5);
    const calls = [];
    const sub = gogo.live('catalog',topics => calls.push([...topics]));
    sources[0].onopen();
    await tick(120);
    assert.deepEqual(calls,[['*']]);
    for (let i=0;i<17;i++) {
        sources[0].change('catalog');
        await tick(20);
    }
    assert.equal(calls.length,1);
    await tick(20);
    assert.deepEqual(calls,[['*'],['catalog']]);
    sources[0].change('catalog');
    sub.request(['manual']);
    await tick(120);
    assert.deepEqual(calls.at(-1),['catalog','manual']);
    await tick(1600);
    assert.equal(calls.length,3);
    sub.stop();
});

test('公开目录慢读取时按批补读尾次事件，保留独立的失败重试延迟',async () => {
    const {gogo,sources,tick} = browser(true,() => .99999);
    let release;
    const calls = [];
    const sub = gogo.live('catalog',topics => {
        calls.push([...topics]);
        if (calls.length === 1) return new Promise(resolve => { release = resolve; });
        if (calls.length === 2) return false;
    });
    sources[0].onopen();
    await tick(120);
    sources[0].change('catalog');
    sources[0].change('catalog');
    await tick(3200);
    assert.equal(calls.length,1);
    release();
    await new Promise(setImmediate);
    await tick(598);
    assert.equal(calls.length,1);
    await tick(1);
    assert.equal(calls.length,2);
    await tick(3998);
    assert.equal(calls.length,2);
    await tick(1);
    assert.deepEqual(calls,[['*'],['catalog'],['catalog']]);
    sub.stop();
});

test('公共目录故障时连接与校准分散，后台不发送，恢复前台立即校准',async () => {
    const {gogo,sources,tick,visible,online,timers} = browser(true,() => .5);
    let count = 0;
    const sub = gogo.live('catalog',() => ++count);
    sources[0].onopen();
    await tick(95359);
    assert.equal(count,1);
    await tick(1);
    assert.equal(count,2);
    sources[0].onerror();
    await tick(2499);
    assert.equal(sources.length,1);
    await tick(1);
    assert.equal(sources.length,2);
    sources[1].onopen();
    visible(false);
    assert.equal(timers.size,0);
    await tick(100000);
    assert.equal(count,3);
    visible(true);
    sources[2].onopen();
    await tick(120);
    assert.equal(count,4);
    online(false);
    online(true);
    await tick(1499);
    assert.equal(sources.length,3);
    await tick(1);
    sources[3].onopen();
    await tick(20);
    assert.equal(count,5);
    sub.stop();
    assert.equal(timers.size,0);
});

test('私有交易通知不受公开目录错峰影响',async () => {
    for (const scope of ['customer','merchant','admin']) {
        const {gogo,sources,tick} = browser(true,() => .99);
        const calls = [];
        const sub = gogo.live(scope,topics=>calls.push([...topics]));
        sources[0].onopen();
        await tick(120);
        sources[0].change('orders');
        await tick(120);
        assert.deepEqual(calls,[['*'],['orders']]);
        sub.stop();
    }
});

test('GG-038 精确库存按批次去重，64 个商品仍可定位，超过后整批回读',async () => {
    const {gogo,sources,tick} = browser();
    const calls = [];
    const sub = gogo.live('catalog',(topics,ids) => calls.push([Array.from(topics),ids && [...ids]]));
    const stock = stockIds => sources[0].signal({topics:['catalog'],stockIds});
    await tick(120);
    const ids = Array.from({length:64},(_,i)=>i+1);
    stock(ids.slice(0,50));
    stock(ids.slice(40));
    await tick(120);
    stock(ids);
    stock([65]);
    stock([66]);
    await tick(120);
    stock([3,3,Number.MAX_SAFE_INTEGER]);
    await tick(120);
    assert.deepEqual(calls,[[['*'],undefined],[['catalog'],ids],[['catalog'],undefined],
        [['catalog'],[3,Number.MAX_SAFE_INTEGER]]]);
    sub.stop();
});

test('GG-038 旧协议、未知主题、异常编号和手动回读优先于同批精确库存',async () => {
    const {gogo,sources,tick} = browser();
    const calls = [];
    const sub = gogo.live('catalog',(_,ids) => calls.push(ids && [...ids]));
    const stock = (stockIds,topics=['catalog']) => sources[0].signal({topics,stockIds});
    async function expectFull(label) {
        await tick(120);
        assert.deepEqual(calls.splice(0),[undefined],label);
    }
    stock([4]); // 首屏校准不能被精确事件覆盖
    await expectFull('首次');
    for (const invalid of [undefined,null,[],4,[4,0],[4,-1],[4,1.1],[4,'4'],[4,null],
        [4,Number.MAX_SAFE_INTEGER+1],Array(65).fill(4)]) {
        stock([4]);
        stock(invalid);
        stock([4]);
        await expectFull('编号 '+JSON.stringify(invalid));
    }
    for (const topics of [[],null,['catalog','unknown'],['catalog','*']]) {
        stock([4],topics);
        stock([4]);
        await expectFull('主题 '+JSON.stringify(topics));
    }
    sources[0].signal({topics:['catalog'],stockIds:[4],version:99});
    stock([4]);
    await expectFull('不能按当前协议解释新版本的编号');
    stock([4]);
    sub.request(['catalog']);
    await expectFull('手动');
    stock([4]);
    await tick(120);
    assert.deepEqual(calls,[[4]]);
    sub.stop();
});

test('GG-038 失败保留原批编号并合并途中事件，全量失败不能被后续编号缩小',async () => {
    const {gogo,sources,tick} = browser();
    const calls = [];
    let release;
    const sub = gogo.live('catalog',(_,ids) => {
        calls.push(ids && [...ids].sort());
        if (calls.length === 2) return new Promise(resolve=>{ release=resolve; });
        if (calls.length === 3 || calls.length === 5) throw Error('回读失败');
    });
    const stock = id => sources[0].signal({topics:['catalog'],stockIds:[id]});
    await tick(120);
    stock(2);
    await tick(120);
    stock(3);
    release(false);
    await new Promise(setImmediate);
    await tick(120);
    stock(4);
    await tick(2000);
    sources[0].change('catalog');
    await tick(120);
    stock(5);
    await tick(2000);
    assert.deepEqual(calls,[undefined,[2],[2,3],[2,3,4],undefined,undefined]);
    sub.stop();
});

test('GG-038 定期校准、断流和重新握手时均保留全量要求',async () => {
    const {gogo,sources,tick} = browser();
    const calls = [];
    const sub = gogo.live('catalog',(topics,ids) => calls.push([topics.has('*'),ids && [...ids]]));
    const stock = () => sources.at(-1).signal({topics:['catalog'],stockIds:[7]});
    sources[0].onopen();
    await tick(89999);
    stock();
    await tick(120);
    stock();
    sources[0].onerror();
    await tick(1000);
    sources[1].onopen();
    stock();
    await tick(120);
    stock();
    await tick(120);
    assert.deepEqual(calls,[[true,undefined],[true,undefined],[true,undefined],[true,undefined],[false,[7]]]);
    sub.stop();
});

test('GG-038 组合流私有主题按原时限独立送达，库存编号只传给目录回调',async () => {
    const {gogo,sources,tick} = browser(true,()=>.5);
    const personal = [], directory = [];
    const sub = gogo.live('storefront',(topics,ids)=>personal.push([[...topics],ids]),{
        userId:17,catalogRefresh:(topics,ids)=>directory.push([[...topics],ids && [...ids]])
    });
    await tick(120);
    sources[0].signal({topics:['catalog'],stockIds:[12]});
    sources[0].change('cart','messages');
    sources[0].signal({topics:['catalog'],stockIds:[13]});
    await tick(120);
    assert.deepEqual(personal,[[['*'],undefined],[['cart','messages'],undefined]]);
    assert.deepEqual(directory,[[['*'],undefined]]);
    await tick(240);
    assert.deepEqual(directory.at(-1),[['catalog'],[12,13]]);
    // 编号与主题不匹配时，不能丢失私有主题，也不能据此缩小目录读取范围。
    sources[0].signal({topics:['orders'],stockIds:[14]});
    await tick(360);
    assert.deepEqual(personal.at(-1),[['orders'],undefined]);
    assert.deepEqual(directory.at(-1),[['catalog'],undefined]);
    sub.stop();
});

test('模拟一万次目录订阅接收同一广播，20 毫秒窗口内的回读定时器分散',async () => {
    // 逐次创建并释放订阅，只度量调度延时，不建立真实连接或模拟服务器容量。
    let seed = 72;
    const random = () => (seed = (Math.imul(seed,1664525)+1013904223) >>> 0) / 2**32;
    const {gogo,sources,tick,timers} = browser(true,random);
    const bins = Array(24).fill(0);
    for (let i=1;i<=10000;i++) {
        const sub = gogo.live('catalog',() => {});
        const source = sources.pop();
        source.onopen();
        await tick(120);
        source.change('catalog');
        const delay = Math.min(...[...timers.values()].map(task=>task.at))-i*120;
        assert.ok(delay>=120 && delay<600);
        bins[Math.floor((delay-120)/20)]++;
        sub.stop();
    }
    assert.equal(timers.size,0);
    assert.ok(Math.min(...bins)>300 && Math.max(...bins)<550,bins.join(','));
});
