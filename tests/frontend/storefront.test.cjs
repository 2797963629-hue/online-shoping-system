const test = require('node:test');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {join} = require('node:path');
const {registerHooks} = require('node:module');
const {page,json,settle,root,liveBrowser} = require('./page.cjs');

const base = pathToFileURL(join(root,'assets/js/')).href;
const endpoint = '/api/events?scope=storefront&expectedUserId=17';
let sequence = 0;

// 每页使用独立 ESM 实例，加载真实的购物车、结算、地址和请求模块。
async function transaction(t,url,{pending=false}={}) {
    const item = {productId:5,productName:'日用品',shopId:8,shopName:'店铺',unitPrice:6,
        stockQty:8,quantity:2,available:true};
    const calls = [],data = {item};
    const p = page(url,async (path,options) => {
        calls.push({path,options});
        const result = await data.respond?.(path,options);
        if (result) return result;
        if (path === '/api/me') return json({userId:17,roleCode:'customer'});
        if (path === '/api/me/cart') return json([item]);
        if (path === '/api/me/addresses') return json([{addressId:7,revision:1,recipient:'甲',phone:'1',location:'街道'}]);
        if (path === '/api/checkouts') return json({groupId:103,totalAmount:12,orders:[{orderId:23,payStatus:'UNPAID',orderAmount:12}]});
        if (path === '/api/me/orders?groupId=103') return json([{orderId:23,payStatus:'PAID'}]);
        throw Error('意外请求 '+path);
    },{useLive:true});
    const browser = liveBrowser(p,()=>.5);
    const sessionStorage = {
        getItem:()=>pending ? JSON.stringify({requestId:'first',items:[{productId:5,quantity:2,confirmedPrice:6}]}) : null,
        setItem(){},removeItem(){}
    };
    const env = {document:p.document,window:p.window,location:p.location,fetch:p.context.fetch,Gogo:p.gogo,sessionStorage};
    for (const [name,value] of Object.entries(env)) {
        const original = Object.getOwnPropertyDescriptor(globalThis,name);
        Object.defineProperty(globalThis,name,{configurable:true,value});
        t.after(()=>{ if (original) Object.defineProperty(globalThis,name,original); else delete globalThis[name]; });
    }
    const key = '#case'+(++sequence);
    const hooks = registerHooks({resolve(specifier,context,next) {
        const resolved = next(specifier,context);
        return resolved.url.startsWith(base) ? {...resolved,url:resolved.url+key,format:'module'} : resolved;
    }});
    try {
        const entry = p.html.match(/src="\/assets\/js\/(customer\/(?:cart|checkout)\.js[^"]*)"/)[1];
        await import(base+entry);
        await settle();
    } finally { hooks.deregister(); }
    assert.deepEqual(browser.sources.map(s=>s.url),[endpoint],p.get('message').textContent || '每个页面只建立一条组合流');
    browser.source().onopen();
    await browser.tick();
    return {...p,...browser,calls,data};
}

test('购物车使用单条组合订阅，公开库存错峰回读，私有数量立即更新，拒绝换号后继续读取',async t => {
    const m = await transaction(t,'/cart.html');
    m.data.item.stockQty=6;
    m.source().change('catalog');
    await m.tick(1519);
    assert.match(m.get('items').textContent,/库存 8/);
    await m.tick(1);
    assert.match(m.get('items').textContent,/库存 6/);
    m.data.item.quantity=3;
    m.source().change('cart');
    await m.tick();
    assert.match(m.get('items').textContent,/18\.00/);
    m.visible(false);
    assert.equal(m.source(),undefined);
    m.data.respond=path=>path==='/api/me/cart' && json({},403);
    m.visible(true);
    assert.equal(m.source().url,endpoint);
    await m.tick();
    assert.equal(m.calls.at(-1).options.headers['X-Expected-User'],'17');
    assert.equal(m.get('basket').hidden,true);
    assert.equal(m.get('sign-in').hidden,false);
    assert.equal(m.source(),undefined);
    assert.equal(m.timers.size,0);
});

test('慢库存回包不能覆盖购物车已经收到的数量变更',async t => {
    const m = await transaction(t,'/cart.html');
    const old = {...m.data.item};
    let release;
    m.data.respond = path=>path==='/api/me/cart' && new Promise(resolve=>{ release=()=>resolve(json([old])); });
    m.source().change('catalog');
    await m.tick(1520);
    m.data.respond=null;
    m.data.item.quantity=3;
    m.source().change('cart');
    await m.tick();
    assert.match(m.get('items').textContent,/18\.00/);
    release();
    await settle();
    assert.match(m.get('items').textContent,/18\.00/);
});

test('结算单流发现库存不足会阻止提交，付款回执继续收订单通知且忽略目录',async t => {
    const m = await transaction(t,'/checkout.html?cart=5');
    m.data.item.stockQty=1;
    m.source().change('catalog');
    await m.tick(1520);
    assert.equal(m.get('submit').disabled,true);
    m.data.item.stockQty=8;
    m.source().change('cart');
    await m.tick();
    assert.equal(m.get('submit').disabled,false);
    await m.get('submit').click();
    assert.equal(m.get('success').hidden,false);
    const before = m.calls.length;
    m.source().change('catalog','orders');
    await m.tick();
    assert.equal(m.get('pay-group').hidden,true);
    assert.match(m.get('result-title').textContent,/已付款/);
    await m.tick(3000);
    assert.deepEqual(m.calls.slice(before).map(c=>c.path),['/api/me/orders?groupId=103']);
    assert.equal(m.sources.length,1);
});

test('待确认结算只接收原账号的流，目录变更不触发回读或重新下单',async t => {
    const m = await transaction(t,'/checkout.html?cart=pending',{pending:true});
    assert.equal(m.get('pending').hidden,false);
    const before = m.calls.length;
    m.source().change('catalog');
    await m.tick(3000);
    assert.equal(m.calls.length,before);
    m.source().onerror();
    await m.tick(2500);
    assert.equal(m.source().url,endpoint);
    assert.equal(m.calls.some(c=>c.options.method==='POST'),false);
    m.data.respond=path=>path==='/api/me/cart' && json({},403);
    m.source().onopen();
    await m.tick();
    assert.equal(m.source(),undefined);
    assert.equal(m.get('pending').hidden,true);
    assert.equal(m.get('sign-in').hidden,false);
});
