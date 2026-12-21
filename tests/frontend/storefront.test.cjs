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
        if (path === '/api/me/conversations/unread') return json({unreadCount:4});
        if (path === '/api/me/cart') return json([item]);
        if (path === '/products/5') {
            const {quantity,available,...product} = item;
            return json({...product,categoryId:1,categoryName:'日用',editVersion:1,hasImage:false});
        }
        if (path === '/api/me/addresses') return json([{addressId:7,revision:1,recipient:'甲',phone:'1',location:'街道'}]);
        if (path === '/api/checkouts') return json({groupId:103,totalAmount:12,orders:[{orderId:23,payStatus:'UNPAID',orderAmount:12}]});
        if (path === '/api/me/orders?groupId=103') return json([{orderId:23,payStatus:'PAID'}]);
        throw Error('意外请求 '+path);
    },{useLive:true,header:true});
    const browser = liveBrowser(p,()=>.5);
    const sessionStorage = {
        getItem:()=>pending ? JSON.stringify({requestId:'first',items:[{productId:5,quantity:2,confirmedPrice:6}]}) : null,
        setItem(){},removeItem(){}
    };
    const env = {document:p.document,window:p.window,location:p.location,fetch:p.context.fetch,
        Gogo:p.gogo,sessionStorage,confirm:p.context.confirm};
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

for (const url of ['/cart.html','/checkout.html?cart=5','/checkout.html?productId=5']) {
    test('GG-038 '+url+' 收到其他商品库存通知仍校准，同帧购物车变更独立生效',async t => {
        const m = await transaction(t,url);
        const badge = m.document.querySelector('[data-store-header]').querySelector('.cart-badge');
        assert.equal(badge.textContent,'2');
        assert.match(m.get('items').textContent,/库存 8 件/);
        m.data.item.stockQty=1;
        m.source().changeStock([99]);
        await m.tick(360);
        if (url==='/cart.html') assert.equal(m.get('all').disabled,true);
        else if (url.includes('cart=')) assert.equal(m.get('submit').disabled,true);
        else assert.equal(Number(m.get('items').querySelector('input').max),1);

        m.data.item.quantity=3;
        m.source().changeStock([99],'catalog','cart');
        await m.tick(120);
        assert.equal(badge.textContent,'3');
        m.data.item.stockQty=6;
        await m.tick(240);
        assert.match(m.get('items').textContent,/库存 6 件/);
        if (url.includes('cart=')) assert.equal(m.get('submit').disabled,true,'购物车数量已变，须重新确认');
    });
}

test('购物车使用单条组合订阅，公开库存错峰回读，私有数量立即更新，拒绝换号后继续读取',async t => {
    const m = await transaction(t,'/cart.html');
    m.data.item.stockQty=6;
    m.source().change('catalog');
    await m.tick(359);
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

test('改量与回读均为 503 后，重连拿到相同快照也恢复购物车，不重放旧写入',async t=>{
    const m=await transaction(t,'/cart.html');
    const input=m.get('items').querySelector('.step').querySelector('input');
    input.value='7';
    input.reportValidity=()=>true;
    m.data.respond=path=>path.startsWith('/api/me/cart') && json({detail:'暂时不可用'},503);
    input.onchange();
    await settle();
    assert.equal(m.get('basket').hidden,true);
    m.source().onerror();
    await m.tick(120);
    m.data.respond=null;
    await m.tick(2600);
    m.source().onopen();
    await m.tick(3000);
    assert.equal(m.get('basket').hidden,false);
    assert.equal(Number(m.get('items').querySelector('.step').querySelector('input').value),2);
    assert.doesNotMatch(m.get('message').textContent,/暂时不可用/);
    assert.deepEqual(m.calls.filter(c=>c.options.method==='PUT').map(c=>c.options.headers['X-Expected-User']),['17']);
});

test('改量后读写同时失败，即使连接未断开也只补读，换号停止恢复',async t=>{
    const m=await transaction(t,'/cart.html');
    m.data.respond=path=>path.startsWith('/api/me/cart') && json({},503);
    await m.get('items').querySelector('.step').querySelectorAll('button')[1].click();
    m.data.respond=path=>path==='/api/me/cart' && json({},403);
    await m.tick(3200);
    assert.equal(m.source(),undefined);
    assert.equal(m.get('items').textContent,'');
    assert.equal(m.calls.filter(c=>c.options.method==='PUT').length,1);
});

test('慢库存回包不能覆盖购物车已经收到的数量变更',async t => {
    const m = await transaction(t,'/cart.html');
    const old = {...m.data.item};
    let release;
    m.data.respond = path=>path==='/api/me/cart' && new Promise(resolve=>{ release=()=>resolve(json([old])); });
    m.source().change('catalog');
    await m.tick(360);
    m.data.respond=null;
    m.data.item.quantity=3;
    m.source().change('cart');
    await m.tick();
    assert.match(m.get('items').textContent,/18\.00/);
    release();
    await settle();
    assert.match(m.get('items').textContent,/18\.00/);
});

test('输入期间校验得到与当前相同的快照，退出输入后也拒绝更早的过期回包',async t => {
    const m = await transaction(t,'/cart.html');
    let release;
    m.data.respond = path=>path==='/api/me/cart' &&
        new Promise(resolve=>{ release=()=>resolve(json([{...m.data.item,quantity:1}])); });
    m.source().change('catalog');
    await m.tick(360);
    m.get('items').querySelector('.step').querySelector('input').focus();
    m.data.respond=null;
    m.source().change('cart');
    await m.tick();
    m.document.activeElement=null;
    release();
    await settle();
    assert.match(m.get('items').textContent,/12\.00/);
});

for (const page of ['cart','checkout']) {
    test(page+' 后发的慢库存请求不压住已返回的私有变更',async t => {
        const m = await transaction(t,page==='cart' ? '/cart.html' : '/checkout.html?cart=5');
        const replies=[];
        m.data.respond=path=>path==='/api/me/cart' && new Promise(resolve=>replies.push(resolve));
        m.source().change('catalog');
        await m.tick(1360);
        m.source().change('cart');
        await m.tick(160);
        assert.equal(replies.length,2);
        replies[0](json([{...m.data.item,quantity:3}]));
        await settle();
        if (page==='cart') assert.match(m.get('items').textContent,/18\.00/);
        else assert.equal(m.get('submit').disabled,true);
        replies[1](json([{...m.data.item,quantity:3}]));
        await settle();
    });
}

test('结算页已经核对的新库存不会被迟到的较早响应覆盖',async t => {
    const m = await transaction(t,'/checkout.html?cart=5');
    let release;
    m.data.respond=path=>path==='/api/me/cart' && new Promise(resolve=>{ release=()=>resolve(json([m.data.item])); });
    m.source().change('catalog');
    await m.tick(360);
    m.data.respond=path=>path==='/api/me/cart' && json([{...m.data.item,quantity:3}]);
    m.source().change('cart');
    await m.tick();
    assert.equal(m.get('submit').disabled,true);
    release();
    await settle();
    assert.equal(m.get('submit').disabled,true);
});

function badges(m) {
    return m.document.querySelector('[data-store-header]').querySelectorAll('.cart-badge').map(b=>b.hidden);
}

test('购物车输入中恢复前台仍校验原用户，同账号保留草稿，换号清除商品、选中和角标',async t => {
    const m = await transaction(t,'/cart.html');
    const draft = m.get('items').querySelector('.step').querySelector('input');
    draft.focus();
    draft.value='7';
    m.data.item.stockQty=9;
    m.visible(false);
    m.visible(true);
    await m.tick();
    assert.equal(m.get('items').querySelector('.step').querySelector('input'),draft);
    assert.equal(draft.value,'7');
    assert.deepEqual(badges(m),[false,false]);
    m.data.respond=path=>path==='/api/me/cart' && json({},403);
    m.visible(false);
    m.visible(true);
    await m.tick();
    assert.equal(m.get('basket').hidden,true);
    assert.equal(m.get('items').textContent,'');
    assert.equal(m.get('sign-in').hidden,false);
    assert.deepEqual(badges(m),[true,true]);
    assert.equal(m.source(),undefined);
    assert.equal(m.timers.size,0);
});

test('待确认购物车保留恢复入口，忽略库存重绘，登出后删除旧入口和角标',async t => {
    const m = await transaction(t,'/cart.html',{pending:true});
    assert.equal(m.get('basket').inert,true);
    assert.equal(m.get('message').querySelector('a').href,'/checkout.html?cart=pending');
    const before = m.calls.length;
    m.source().change('catalog');
    await m.tick(360);
    assert.equal(m.calls.length,before);
    m.data.respond=path=>path==='/api/me/cart' && json({},401);
    m.source().onerror();
    await m.tick();
    assert.equal(m.get('basket').hidden,true);
    assert.equal(m.get('items').textContent,'');
    assert.equal(m.get('message').querySelector('a'),null);
    assert.equal(m.get('sign-in').hidden,false);
    assert.deepEqual(badges(m),[true,true]);
    assert.equal(m.source(),undefined);
    assert.equal(m.timers.size,0);
});

test('正在提交的结算恢复时校验原账号，换号清空地址、商品和角标，迟到的回执不能重新展示',async t => {
    const m = await transaction(t,'/checkout.html?cart=5');
    let release;
    m.data.respond=path=>path==='/api/checkouts' &&
        new Promise(resolve=>{ release=()=>resolve(json({groupId:103,orders:[{orderId:23,payStatus:'UNPAID',orderAmount:12}]})); });
    const buying = m.get('submit').click();
    await settle();
    m.visible(false);
    m.data.respond=path=>path==='/api/me/cart' && json({},403);
    m.visible(true);
    await m.tick();
    assert.equal(m.get('sign-in').hidden,false);
    assert.equal(m.get('address-list').textContent,'');
    assert.equal(m.get('items').textContent,'');
    assert.deepEqual(badges(m),[true,true]);
    assert.equal(m.source(),undefined);
    release();
    await buying;
    assert.equal(m.get('success').hidden,true);
    assert.equal(m.get('receipt').textContent,'');
});

for (const status of [401,403]) {
    test('结算地址操作直接收到 '+status+' 即清理旧收货地址和商品，无需等待下一次推送',async t=>{
        const m=await transaction(t,'/checkout.html?cart=5');
        m.data.respond=path=>path.startsWith('/api/me/addresses') && json({},status);
        if (status===403) {
            m.get('address-list').querySelectorAll('button').at(-1).click();
            await settle();
        } else await m.get('cancel-address').click();
        assert.equal(m.get('address-list').textContent,'');
        assert.equal(m.get('items').textContent,'');
        assert.equal(m.get('sign-in').hidden,false);
        assert.equal(m.get('book').hidden,true);
        assert.equal(m.source(),undefined);
        assert.deepEqual(badges(m),[true,true]);
        await m.tick(3000);
        assert.equal(m.calls.filter(c=>c.options.method==='DELETE').length,status===403?1:0);
    });
}

for (const delayed of ['DELETE','GET']) {
    test('换号后地址删除流程的迟到 '+delayed+' 不能重新读取或显示旧地址',async t => {
        const m = await transaction(t,'/checkout.html?cart=5');
        let release;
        const old = [{addressId:8,revision:2,recipient:'原顾客',phone:'123',location:'原地址'}];
        m.data.respond = (path,options)=>{
            if (path==='/api/me/cart') return json({},403);
            if (path==='/api/me/addresses/7?revision=1' && options.method==='DELETE') {
                if (delayed==='DELETE') return new Promise(resolve=>{ release=()=>resolve(json(null,204)); });
                return json(null,204);
            }
            if (path==='/api/me/addresses') {
                if (delayed==='GET') return new Promise(resolve=>{ release=()=>resolve(json(old)); });
                return json(old);
            }
        };
        m.get('address-list').querySelectorAll('button').find(b=>b.textContent==='删除').click();
        await settle();
        assert.equal(m.calls.at(-1).options.method,delayed);
        assert.equal(m.calls.at(-1).options.headers['X-Expected-User'],'17');
        m.visible(false);
        m.visible(true);
        await m.tick();
        assert.equal(m.get('sign-in').hidden,false);
        assert.equal(m.get('address-list').textContent,'');
        const before = m.calls.length;
        release();
        await settle();
        assert.equal(m.calls.length,before);
        assert.equal(m.get('address-list').textContent,'');
        assert.equal(m.get('book').hidden,true);
    });
}

test('结算单流发现库存不足会阻止提交，付款回执继续收订单通知且忽略目录',async t => {
    const m = await transaction(t,'/checkout.html?cart=5');
    m.data.item.stockQty=1;
    m.source().change('catalog');
    await m.tick(360);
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

test('查询待确认结算时身份失效，迟到的购物车回包不能恢复旧角标',async t => {
    const m = await transaction(t,'/checkout.html?cart=pending',{pending:true});
    let release;
    m.data.respond=path=>{
        if (path==='/api/me/cart') return new Promise(resolve=>{ release=()=>resolve(json([m.data.item])); });
        if (path==='/api/checkouts/first') return json({},401);
    };
    m.source().change('cart');
    await m.tick();
    await m.get('lookup').click();
    assert.equal(m.get('sign-in').hidden,false);
    release();
    await settle();
    assert.deepEqual(badges(m),[true,true]);
});
