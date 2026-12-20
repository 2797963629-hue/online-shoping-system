const {test,afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {join} = require('node:path');
const {registerHooks} = require('node:module');
const {page,json,settle,root,read,liveBrowser} = require('./page.cjs');

const buyer = {userId:17,loginName:'buyer_lin',roleCode:'customer'};
const base = pathToFileURL(join(root,'assets/js/')).href;
let sequence = 0;
const original = new Map();
afterEach(() => {
    for (const [key,value] of original) {
        if (value) Object.defineProperty(globalThis,key,value);
        else delete globalThis[key];
    }
    original.clear();
});

// CI 使用 Node 24。按测试隔离模块缓存，保留页面真实的 ESM 导入链。
// idOnly 模拟旧版 request.js 的约定，忽略 fullProfile，总是按默认方式返回用户编号。
async function profile({search='',idOnly=false,oldUi=false,renderFault=false,respond,useLive=false}={}) {
    const calls = [];
    const p = page('/profile.html'+search,async (path,options) => {
        calls.push({path,options});
        const response = await respond?.(path,options);
        if (response) return response;
        if (path === '/api/me') return json(buyer);
        if (path === '/api/me/shop') return json({});
        if (path.startsWith('/api/me/orders')) return json([]);
        throw new Error('意外请求 '+path);
    },{useLive,header:useLive});
    const clock=useLive ? liveBrowser(p) : {};
    p.get('application-form').content = {firstElementChild:{cloneNode:() => p.document.createElement('form')}};
    if (oldUi) delete p.gogo.storeAccount;
    if (renderFault) p.gogo.icon = () => { throw new TypeError('故障注入'); };
    p.script('common/fulfillment.js');
    p.script('common/after-sale.js');
    p.context.crypto=crypto;
    const env = {document:p.document,window:p.window,location:p.location,fetch:p.context.fetch,
        Gogo:p.gogo,orderFlow:p.run('orderFlow'),afterSale:p.run('afterSale'),confirm:p.context.confirm};
    for (const [key,value] of Object.entries(env)) {
        if (!original.has(key)) original.set(key,Object.getOwnPropertyDescriptor(globalThis,key));
        globalThis[key] = value;
    }
    const key = '#case'+(++sequence);
    const hooks = registerHooks({
        resolve(specifier,context,next) {
            const resolved = next(specifier,context);
            if (resolved.url.startsWith(base)) return {...resolved,url:resolved.url+key,format:'module'};
            return resolved;
        },
        load(url,context,next) {
            if (idOnly && url.startsWith(base+'common/request.js?')) {
                const source = read('assets/js/common/request.js').replace('export async function customer(',
                    'export function customer(){return currentCustomer()} async function currentCustomer(');
                return {source,format:'module',shortCircuit:true};
            }
            return next(url,context);
        }
    });
    try {
        const entry = p.html.match(/src="\/assets\/js\/(customer\/account\.js[^"]*)"/)[1];
        await import(base+entry);
        await settle();
    } finally { hooks.deregister(); }
    return {...p,...clock,calls};
}

for (const [badge,status] of [['cart',403],['conversations/unread',401]]) {
    test('GG-034 订单和店铺 503 时独立角标 '+badge+' 返回 '+status+' 也要清理身份',async ()=>{
        let outage=false;
        const p=await profile({useLive:true,respond:path=>{
            if (outage && path==='/api/me/'+badge) return json({},status);
            if (path==='/api/me/cart') return json([]);
            if (path==='/api/me/conversations/unread') return json({unreadCount:1});
            if (outage) return json({},503);
        }});
        assert.equal(p.get('center').hidden,false);
        outage=true;
        p.source().onopen();
        await p.tick();
        assert.equal(p.calls.filter(c=>c.path==='/api/me/orders').length,2);
        assert.equal(p.calls.at(-1).options.headers['X-Expected-User'],'17');
        assert.equal(p.get('center').hidden,true);
        assert.equal(p.source(),undefined);
        assert.equal(p.get('sign-in').hidden,false);
    });
    test('GG-034 换号后旧 '+badge+' 拒绝回执不清理新账号',async ()=>{
        let delay=false,release;
        const p=await profile({useLive:true,respond:path=>{
            if (delay && path==='/api/me/'+badge) return new Promise(resolve=>{release=resolve;});
            if (path==='/api/me/cart') return json([]);
            if (path==='/api/me/conversations/unread') return json({unreadCount:1});
        }});
        delay=true;
        p.source().onopen();
        await p.tick();
        const denials=[];
        p.gogo.bindUser(29,status=>denials.push(status));
        p.gogo.unread(3);
        release(json({},status));
        await settle();
        assert.deepEqual(denials,[]);
        assert.equal(p.gogo.userHeaders()['X-Expected-User'],'29');
        assert.equal(p.get('center').hidden,false);
    });
}

test('个人中心删除地址收到 403 后立即隐藏个人信息，迟到的地址读取不得显示旧内容',async ()=>{
    const old=[{addressId:4,revision:2,recipient:'原顾客',phone:'1',location:'旧地址'}];
    let slow=false,finish;
    const p=await profile({search:'?view=addresses',respond:(path,options)=>{
        if (options.method==='DELETE') return json({},403);
        if (path==='/api/me/addresses') return slow ? new Promise(resolve=>{finish=resolve;}) : json(old);
    }});
    assert.match(p.get('address-list').textContent,/原顾客/);
    slow=true;
    const pending=p.get('cancel-address').click();
    p.get('address-list').querySelectorAll('button').at(-1).click();
    await settle();
    assert.equal(p.calls.at(-1).options.headers['X-Expected-User'],'17');
    finish(json([{...old[0],revision:3}]));
    await pending;
    assert.equal(p.get('center').hidden,true);
    assert.equal(p.get('address-list').textContent,'');
    assert.equal(p.get('sign-in').hidden,false);
    assert.equal(p.calls.filter(c=>c.options.method==='DELETE').length,1);
});

test('GG-034 身份失效后迟到的支付成功不再触发订单读取或重复付款',async ()=>{
    const order={orderId:42,groupId:88,orderStatus:'UNPAID',payStatus:'UNPAID',shopName:'店铺',
        createdAt:'2026-12-17T09:00:00',quantity:2,orderAmount:7,deadlineMs:Date.now()+60000,
        items:[{productName:'书',quantity:2,salePrice:3.5}]};
    let switched=false,finish;
    const p=await profile({respond:(path,options)=>{
        if (options.method==='PUT') return new Promise(resolve=>{finish=resolve;});
        if (path==='/api/me/orders') return switched ? json({},403) : json([order]);
    }});
    p.get('account-content').querySelector('.payment-panel').querySelector('button').click();
    await settle();
    switched=true;
    await p.context.live('orders');
    assert.equal(p.get('center').hidden,true);
    const count=p.calls.length;
    finish(json(null,204));
    await settle();
    assert.equal(p.calls.length,count);
    assert.equal(p.calls.filter(c=>c.options.method==='PUT').length,1);
    assert.ok(p.calls.filter(c=>c.path.startsWith('/api/me/')).every(c=>c.options.headers['X-Expected-User']==='17'));
    assert.equal(p.get('center').hidden,true);
});

for (const action of ['订单记录','申请退货']) {
    test('GG-034 换号后'+action+'返回 403 立即隐藏订单，停止旧会话',async ()=>{
        const order={orderId:42,groupId:88,orderStatus:'SHIPPED',payStatus:'PAID',shopName:'店铺',
            createdAt:'2026-12-17T09:00:00',quantity:2,orderAmount:7,
            items:[{productName:'书',quantity:2,salePrice:3.5}]};
        const p=await profile({respond:path=>{
            if (path==='/api/me/orders') return json([order]);
            if (path.startsWith('/api/me/orders/')) return json({},403);
        }});
        const content=p.get('account-content');
        assert.match(content.textContent,/店铺/);
        if (action==='订单记录') {
            const list=content.querySelector('.order-events');
            list.open=true;
            await list.ontoggle();
        } else {
            const form=content.querySelector('.after-form');
            form.closest=()=>content.querySelector('.after-panel');
            p.context.FormData=class extends Map { constructor() { super(); } };
            form.querySelector('textarea').value='商品不合适';
            await form.submit();
        }
        assert.equal(p.calls.at(-1).options.headers['X-Expected-User'],'17');
        assert.equal(p.calls.filter(c=>c.path.startsWith('/api/me/orders/')).length,1);
        assert.equal(p.get('center').hidden,true);
        assert.equal(content.textContent,'');
    });
}

test('顾客退出绑定当前页面身份，重复点击只发一次 DELETE，成功返回商城',async ()=>{
    let resolveLogout;
    const delayed=new Promise(resolve=>{resolveLogout=resolve;});
    const p=await profile({respond:path=>path==='/api/session' && delayed});
    const logout=p.get('logout');
    const pending=logout.click();
    const duplicate=logout.onclick();
    const calls=p.calls.filter(c=>c.path==='/api/session');
    resolveLogout(json(null,204));
    await Promise.all([pending,duplicate]);
    assert.equal(calls.length,1);
    assert.equal(calls[0].options.method,'DELETE');
    assert.equal(calls[0].options.headers['X-Expected-User'],String(buyer.userId));
    assert.deepEqual(p.redirects,[p.location.origin+'/shop.html']);
});

test('旧个人中心退出时新会话不受影响，提示换号再刷新，不重新取号注销',async ()=>{
    let session=buyer.userId;
    const events=[];
    const p=await profile({respond:(path,options)=>{
        if (path!=='/api/session') return;
        const expected=options.headers['X-Expected-User'];
        if (expected && expected!==String(session)) return json({},403);
        session=null;
        return json(null,204);
    }});
    p.window.alert=message=>events.push(message);
    p.location.reload=()=>events.push('reload');
    session=29;
    p.gogo.bindUser(session);
    await p.get('logout').click();
    assert.equal(session,29);
    assert.equal(p.calls.filter(c=>c.path==='/api/me').length,1);
    assert.equal(p.calls.filter(c=>c.path==='/api/session').length,1);
    assert.equal(p.get('center').hidden,true);
    assert.match(events[0],/账号已切换/);
    assert.equal(events[1],'reload');
    assert.deepEqual(p.redirects,[]);
});

test('未绑定身份的个人中心禁止发送注销，网络失败允许手动用原身份重试',async ()=>{
    const old=await profile({idOnly:true});
    await old.get('logout').click();
    assert.equal(old.calls.some(c=>c.path==='/api/session'),false);
    let offline=true;
    const p=await profile({respond:path=>{
        if (path!=='/api/session') return;
        if (offline) throw new TypeError('断网');
        return json(null,204);
    }});
    await p.get('logout').click();
    assert.equal(p.get('logout').disabled,false);
    assert.deepEqual(p.redirects,[]);
    offline=false;
    await p.get('logout').click();
    assert.deepEqual(p.calls.filter(c=>c.path==='/api/session').map(c=>c.options.headers['X-Expected-User']),['17','17']);
    assert.deepEqual(p.redirects,[p.location.origin+'/shop.html']);
});

test('旧 request.js 仅返回编号时头像取值可复现 TypeError，新页面在渲染和查单前提示版本不一致',async () => {
    const p = await profile({idOnly:true});
    // 用同一身份、实际头像渲染函数复现没有校验时的行为。
    const identity = read('assets/js/customer/account.js').match(/function identity\(data\) \{[\s\S]*?\n\}/)[0];
    p.context.$ = p.get;
    p.context.account = buyer.userId;
    assert.throws(() => p.run(identity+'\nidentity({})'),{name:'TypeError'});
    assert.match(p.get('message').textContent,/资源版本不一致/);
    assert.equal(p.get('retry-account').hidden,false);
    assert.deepEqual(p.calls.map(c=>c.path),['/api/me']);
});

test('旧 ui.js 缺少 storeAccount 会抛 TypeError，新请求模块明确提示强制刷新',async () => {
    const p = await profile({oldUi:true});
    assert.throws(() => p.gogo.storeAccount(buyer),TypeError);
    assert.match(p.get('message').textContent,/资源版本不一致.*强制刷新/);
    assert.deepEqual(p.calls.map(c=>c.path),['/api/me']);
});

test('个人中心渲染 TypeError 与连接失败分开显示，网络恢复可重试',async () => {
    const broken = await profile({renderFault:true});
    assert.match(broken.get('message').textContent,/页面显示异常/);
    let offline = true;
    const p = await profile({respond:() => {
        if (offline) throw new TypeError('fetch failed');
    }});
    assert.match(p.get('message').textContent,/连接失败/);
    offline = false;
    await p.get('retry-account').click();
    assert.equal(p.get('message').textContent,'');
    assert.equal(p.get('login-name').textContent,buyer.loginName);
    assert.equal(p.get('avatar').textContent,'B');
    assert.equal(p.get('center').hidden,false);
    assert.match(p.get('account-content').textContent,/暂无订单/);
});

test('未登录访问指定订单，登录后仍回到原查询，外站 next 回落到个人中心',async () => {
    const search = '?orderId=42&state=UNPAID';
    const p = await profile({search,respond:() => json({},401)});
    const target = new URL(p.redirects[0]);
    assert.equal(target.pathname,'/login.html');
    assert.equal(target.searchParams.get('next'),'/profile.html'+search);
    for (const url of [target.href,'/login.html?next=https://external.invalid/']) {
        const login = page(url,async path => {
            assert.equal(path,'/api/session');
            return json(buyer);
        });
        login.script('customer/login.js');
        login.get('loginName').value = buyer.loginName;
        await login.get('auth').submit();
        assert.equal(login.redirects[0],p.location.origin+'/profile.html'+(url === target.href ? search : ''));
    }
});

test('同组顾客订单仍按整组金额付款，单号查询不产生局部金额的付款按钮',async () => {
    const unpaid = [42,43].map(orderId => ({
        orderId,groupId:88,orderStatus:'UNPAID',payStatus:'UNPAID',shopName:'店铺'+orderId,
        createdAt:'2026-12-17T09:00:00',quantity:2,orderAmount:7,deadlineMs:Date.now()+60000,
        items:[{productName:'书',quantity:2,salePrice:3.5}]
    }));
    const respond = path => {
        if (path === '/api/me/orders?groupId=88') return json(unpaid);
        if (path === '/api/me/orders?orderId=42') return json(unpaid.slice(0,1));
    };
    const group = await profile({search:'?groupId=88',respond});
    assert.equal(group.get('message').textContent,'');
    assert.equal(group.calls.at(-1).options.headers['X-Expected-User'],'17');
    const payments = group.get('account-content').querySelectorAll('.payment-panel');
    assert.equal(payments.length,1);
    assert.match(payments[0].textContent,/¥14\.00/);
    const single = await profile({search:'?orderId=42',respond});
    assert.equal(single.get('account-content').querySelector('.payment-panel'),null);
    assert.match(single.get('account-content').textContent,/查看整组并付款/);
});
