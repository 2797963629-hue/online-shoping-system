const {test,afterEach} = require('node:test');
const assert = require('node:assert/strict');
const {pathToFileURL} = require('node:url');
const {join} = require('node:path');
const {registerHooks} = require('node:module');
const {page,json,settle,root,read} = require('./page.cjs');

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
async function profile({search='',idOnly=false,oldUi=false,renderFault=false,respond}={}) {
    const calls = [];
    const p = page('/profile.html'+search,async (path,options) => {
        calls.push({path,options});
        const response = await respond?.(path,options);
        if (response) return response;
        if (path === '/api/me') return json(buyer);
        if (path === '/api/me/shop') return json({});
        if (path.startsWith('/api/me/orders')) return json([]);
        throw new Error('意外请求 '+path);
    });
    p.get('application-form').content = {firstElementChild:{cloneNode:() => p.document.createElement('form')}};
    if (oldUi) delete p.gogo.storeAccount;
    if (renderFault) p.gogo.icon = () => { throw new TypeError('故障注入'); };
    p.script('common/fulfillment.js');
    const env = {document:p.document,window:p.window,location:p.location,fetch:p.context.fetch,
        Gogo:p.gogo,orderFlow:p.run('orderFlow')};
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
    return {...p,calls};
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
