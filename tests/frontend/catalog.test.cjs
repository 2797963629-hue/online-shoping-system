const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json,settle,liveBrowser} = require('./page.cjs');

function products(n) {
    return Array.from({length:n},(_,i) => ({
        productId:i+1,productName:(i%2 ? '文具' : '日用')+(i+1),shopId:i%3+10,shopName:'店铺'+i%3,
        unitPrice:i%4+1,stockQty:4,categoryId:i<24 ? 1 : 2,categoryName:i<24 ? '自用' : '礼品',
        editVersion:1,hasImage:false
    }));
}

// 模拟服务端先过滤、再排序、最后取页。用例检查实际渲染的商品和请求轨迹。
function productApi(items,url) {
    const q = url.searchParams;
    if (url.pathname === '/products/categories') {
        const categories = new Map(items.map(p => [p.categoryId,p.categoryName]));
        return json([...categories].map(([categoryId,categoryName]) => ({categoryId,categoryName})));
    }
    if (url.pathname !== '/products/page') {
        const found = items.find(p => url.pathname === '/products/'+p.productId);
        return found ? json(found) : json({},404);
    }
    const page = Number(q.get('page')), pageSize = Number(q.get('pageSize'));
    const sort = q.get('sort');
    const visible = items.filter(p => !q.has('shopId') || p.shopId === Number(q.get('shopId')));
    const matches = visible.filter(p =>
        (!q.has('keyword') || p.productName.includes(q.get('keyword'))) &&
        (!q.has('categoryId') || p.categoryId === Number(q.get('categoryId'))) &&
        (q.get('inStock') !== '1' || p.stockQty > 0));
    matches.sort((a,b) => (sort === 'stock' ? Number(!a.stockQty) - Number(!b.stockQty) :
        (a.unitPrice-b.unitPrice)*(sort === 'low' ? 1 : -1)) || a.productId-b.productId);
    const data = {items:matches.slice((page-1)*pageSize,page*pageSize),page,pageSize,total:matches.length};
    if (q.get('includeCategories') === 'true') {
        data.categories = [...new Map(visible.map(p => [p.categoryId,p.categoryName]))]
            .map(([categoryId,categoryName]) => ({categoryId,categoryName}));
    }
    return json(data);
}

// 运行真实的 Gogo.live、商品页以及购物车交互，只有 IO、时钟和 DOM 由测试提供。
async function shop(t,n,{route='/shop.html',query='',customer=false,respond,random,header=false,beforeOpen}={}) {
    const calls = [],unexpected = [];
    const data = {items:products(n),cart:[],respond};
    const p = page(route+query,async (path,options) => {
        const url = new URL(path,'https://test.invalid/');
        calls.push({path,url,options});
        if (url.pathname === '/products') unexpected.push(path);
        const override = await data.respond?.(url,options);
        if (override) return override;
        if (url.pathname === '/products/shops/10') return json({shopId:10,shopName:'店铺0',introduction:'欢迎来店 <b>逛逛</b>'});
        if (url.pathname.startsWith('/products/')) return productApi(data.items,url);
        if (path === '/api/me') return customer ? json({userId:17,roleCode:'customer'}) : json({},401);
        if (path === '/api/me/shop') return json({});
        if (path === '/api/me/cart') return json(data.cart);
        if (path === '/api/me/conversations/unread') return json({unreadCount:1});
        unexpected.push(path);
        return json({},404);
    },{useLive:true,header});
    t.after(() => {
        assert.deepEqual(unexpected,[]);
        for (const {url} of calls.filter(c=>c.url.pathname === '/products/page')) {
            assert.match(url.searchParams.get('page'),/^[1-9]\d*$/);
            assert.equal(url.searchParams.get('pageSize'),'24');
            assert.match(url.searchParams.get('sort'),/^(low|high|stock)$/);
        }
    });
    const browser = liveBrowser(p,random);
    const {source,tick} = browser;
    const href = Object.getOwnPropertyDescriptor(URL.prototype,'href');
    Object.defineProperty(p.location,'href',{...href,set(value){href.set.call(this,new URL(value,this).href);}});
    assert.match(p.html,/src="\/assets\/js\/customer\/product-catalog\.js\?v=/);
    p.script('customer/product-catalog.js');
    await settle();
    beforeOpen?.(data);
    source()?.onopen();
    await tick();
    const paths = name => calls.filter(c => c.url.pathname === name);
    const pages = () => paths('/products/page').map(c => Object.fromEntries(c.url.searchParams));
    const results = p.get('results');
    return {...p,...browser,data,calls,paths,pages,results,
        change:async () => {source().change();await tick();},
        ids:() => results.querySelectorAll('.photo').map(image=>Number(image.dataset.product)),
        jump:n => {p.get('page-input').value=String(n);return p.get('page-jump').submit();},
        find:name => p.get('categories').children.find(n=>n.textContent === name),
        search:q => {p.get('keyword').value=q;return p.get('search').submit();}
    };
}

test('登录首页只握手一次，目录与购物车、未读消息同帧时仍分别错峰和及时刷新',async t => {
    const m = await shop(t,2,{customer:true,header:true,random:()=>.5});
    assert.deepEqual(m.sources.map(s=>s.url),['/api/events?scope=storefront&expectedUserId=17']);
    const carts = m.paths('/api/me/cart').length, unread = m.paths('/api/me/conversations/unread').length;
    m.data.cart = [{productId:1,quantity:4,stockQty:4}];
    m.source().change('catalog','cart','messages');
    await m.tick();
    assert.equal(m.paths('/api/me/cart').length,carts+1);
    assert.equal(m.paths('/api/me/conversations/unread').length,unread+1);
    assert.equal(m.results.querySelector('.add').disabled,true);
    m.source().change('catalog');
    await m.tick(239);
    assert.equal(m.pages().length,1);
    await m.tick(1);
    assert.equal(m.pages().length,2);
    assert.equal(m.pages().at(-1).includeCategories,'true');
    assert.equal(m.paths('/api/me/cart').length,carts+1);
});

test('购物车单独 503 恢复后补读角标和上限，不需要等待下一次推送',async t=>{
    const m=await shop(t,1,{customer:true,header:true});
    m.data.cart=[{productId:1,quantity:4,stockQty:4}];
    m.source().change('cart');
    await m.tick();
    assert.equal(m.results.querySelector('.add').disabled,true);
    m.data.respond=url=>url.pathname==='/api/me/cart' && json({},503);
    m.source().change('cart');
    await m.tick();
    const before=m.paths('/api/me/cart').length;
    m.data.respond=null;
    await m.tick(3000);
    assert.equal(m.paths('/api/me/cart').length,before+1);
    assert.equal(m.results.querySelector('.add').disabled,true);
    const badge=m.document.querySelector('[data-store-header]').querySelector('.cart-badge');
    assert.equal(badge.textContent,'4');
    assert.equal(m.sources.length,1);
    assert.equal(m.calls.some(c=>c.options.method==='POST'),false);
});

test('顾客资料和购物车同时变更时同时恢复店铺身份与加购上限',async t => {
    const m = await shop(t,2,{customer:true});
    m.data.respond = url=>url.pathname === '/api/me/shop' && json({shop:{shopId:11}});
    m.data.cart = [{productId:1,quantity:4,stockQty:4}];
    m.source().change('catalog','profile','cart');
    await m.tick();
    assert.equal(m.sources.length,1);
    assert.equal(m.paths('/api/me/shop').at(-1).options.headers['X-Expected-User'],'17');
    assert.deepEqual(m.results.querySelectorAll('.add').map(b=>b.disabled),[true,true]);
});

test('慢目录请求不阻塞私有变更，期间的多次广播保留末次且重新错峰',async t => {
    const m = await shop(t,1,{customer:true,random:()=>.5});
    let release;
    m.data.respond = url => url.pathname === '/products/page' &&
        new Promise(resolve => { release=()=>resolve(productApi(products(1),url)); });
    m.source().change('catalog');
    await m.tick(360);
    assert.equal(m.pages().length,2);
    m.data.cart = [{productId:1,quantity:4,stockQty:4}];
    m.source().change('cart','catalog');
    m.source().change('catalog');
    await m.tick();
    assert.equal(m.results.querySelector('.add').disabled,true);
    m.data.respond = null;
    m.data.items[0].productName = '尾次变更';
    release();
    await settle();
    await m.tick(359);
    assert.equal(m.pages().length,2);
    await m.tick(1);
    assert.equal(m.pages().length,3);
    assert.match(m.results.textContent,/尾次变更/);
});

test('身份慢时首屏仍能浏览商品，确认顾客后只开一次连接',async t => {
    let release;
    const m = await shop(t,1,{respond:url=>url.pathname==='/api/me' &&
        new Promise(resolve=>{ release=()=>resolve(json({userId:17,roleCode:'customer'})); })});
    assert.deepEqual(m.ids(),[1]);
    assert.equal(m.sources.length,0);
    release();
    await settle();
    assert.deepEqual(m.sources.map(s=>s.url),['/api/events?scope=storefront&expectedUserId=17']);
});

test('首页换号与退出重绑订阅，旧回包和断开的旧连接均不能改写新账号',async t => {
    const m = await shop(t,1,{customer:true});
    const old = m.source();
    let release;
    m.data.respond = url => url.pathname === '/api/me/cart' &&
        new Promise(resolve=>{ release=()=>resolve(json([{productId:1,quantity:4,stockQty:4}])); });
    old.change('cart');
    await m.tick();
    m.visible(false);
    assert.equal(m.source(),undefined);
    m.data.respond = url=>url.pathname === '/api/me' && json({userId:29,roleCode:'customer'});
    m.visible(true);
    await settle();
    assert.equal(m.source().url,'/api/events?scope=storefront&expectedUserId=29');
    assert.equal(m.sources.filter(s=>!s.closed).length,1);
    assert.equal(m.sources.length,2,'恢复可见时先核对身份，不能尝试重连旧账号');
    m.source().onopen();
    await m.tick();
    const count = m.paths('/api/me/cart').length;
    release();
    await settle();
    old.change('cart','catalog');
    await m.tick(3000);
    assert.equal(m.paths('/api/me/cart').length,count);
    assert.equal(m.paths('/api/me/cart').at(-1).options.headers['X-Expected-User'],'29');
    assert.equal(m.results.querySelector('.add').disabled,false);
    m.data.respond = url=>['/api/me','/api/me/cart'].includes(url.pathname) && json({},401);
    m.source().onerror();
    await m.tick(3000);
    assert.deepEqual(m.sources.filter(s=>!s.closed).map(s=>s.url),['/api/events?scope=catalog']);
});

test('前一账号的加购失败回执不能覆盖换号后的提示与角标',async t => {
    const m = await shop(t,1,{customer:true});
    let release;
    m.data.respond = url=>url.pathname==='/api/me/cart/1' &&
        new Promise(resolve=>{ release=()=>resolve(json({detail:'旧账号请求失败'},403)); });
    const buying = m.results.querySelector('.add').click();
    await settle();
    m.visible(false);
    m.data.respond = url=>url.pathname==='/api/me' && json({userId:29,roleCode:'customer'});
    m.data.cart = [{productId:1,quantity:4,stockQty:4}];
    m.visible(true);
    await settle();
    m.source().onopen();
    await m.tick();
    release();
    await buying;
    await m.tick(2000);
    assert.equal(m.get('toast').hidden,true);
    assert.equal(m.paths('/api/me').length,2);
    assert.equal(m.results.querySelector('.add').disabled,true);
    assert.equal(m.paths('/api/me/cart').at(-1).options.headers['X-Expected-User'],'29');
});

test('换号后不等待旧账号加购，旧回执不能解锁新账号同商品的请求',async t => {
    const m = await shop(t,1,{customer:true});
    let finishOld,finishNew;
    m.data.respond=url=>url.pathname==='/api/me/cart/1' &&
        new Promise(resolve=>{ finishOld=()=>resolve(json(null,204)); });
    const old = m.results.querySelector('.add').click();
    await settle();
    m.visible(false);
    m.data.respond = url=>{
        if (url.pathname==='/api/me') return json({userId:29,roleCode:'customer'});
        if (url.pathname==='/api/me/cart/1') return new Promise(resolve=>{ finishNew=()=>resolve(json(null,204)); });
    };
    m.visible(true);
    await settle();
    m.source().onopen();
    m.source().change('cart','catalog');
    m.data.items[0].productName='新账号商品';
    await m.tick();
    assert.equal(m.paths('/api/me/cart').at(-1).options.headers['X-Expected-User'],'29');
    assert.match(m.results.textContent,/新账号商品/);
    const button = m.results.querySelector('.add');
    const current = button.click();
    await settle();
    assert.equal(m.paths('/api/me/cart/1').at(-1).options.headers['X-Expected-User'],'29');
    finishOld();
    await old;
    assert.equal(button.disabled,true);
    finishNew();
    await current;
    assert.equal(button.disabled,false);
});

test('同账号两个标签各一条连接，隐藏与断网互不影响，恢复联网后错峰重连',async t => {
    const left = await shop(t,1,{customer:true,random:()=>.5});
    const right = await shop(t,1,{customer:true,random:()=>.5});
    left.visible(false);
    assert.equal(left.source(),undefined);
    assert.equal(left.timers.size,0);
    right.source().change('catalog');
    await right.tick(360);
    assert.equal(right.pages().length,2);
    assert.equal(left.pages().length,1);
    right.context.navigator.onLine = false;
    right.window.dispatchEvent(new Event('offline'));
    assert.equal(right.timers.size,0);
    assert.equal(right.source(),undefined);
    right.context.navigator.onLine = true;
    right.window.dispatchEvent(new Event('online'));
    await right.tick(1499);
    assert.equal(right.source(),undefined);
    await right.tick(1);
    assert.equal(right.source().url,'/api/events?scope=storefront&expectedUserId=17');
    right.source().onopen();
    await right.tick(20);
    assert.equal(right.pages().length,3);
    assert.equal(left.source(),undefined);
});

test('首次身份校验遇到断网，恢复联网后会从公开订阅恢复到当前顾客',async t => {
    const m = await shop(t,1,{customer:true,respond:url=>{ if (url.pathname==='/api/me') throw Error('断网'); }});
    assert.equal(m.source().url,'/api/events?scope=catalog');
    m.context.navigator.onLine = false;
    m.window.dispatchEvent(new Event('offline'));
    m.data.respond = null;
    m.context.navigator.onLine = true;
    m.window.dispatchEvent(new Event('online'));
    await settle();
    await m.tick(3000);
    assert.deepEqual(m.sources.filter(s=>!s.closed).map(s=>s.url),['/api/events?scope=storefront&expectedUserId=17']);
});

test('断流后身份接口短暂 503，保持目录可用，逐次退避并自动恢复新账号',async t => {
    const m = await shop(t,1,{customer:true});
    m.data.respond = url=>['/api/me','/api/me/cart'].includes(url.pathname) && json({},503);
    m.source().onerror();
    await m.tick();
    const publicFeed = m.source();
    assert.equal(publicFeed.url,'/api/events?scope=catalog');
    publicFeed.onopen();
    m.data.items[0].productName='恢复期间的更新';
    await m.change();
    assert.match(m.results.textContent,/恢复期间的更新/);
    await m.tick(879);
    assert.equal(m.paths('/api/me').length,2);
    await m.tick(1);
    assert.equal(m.paths('/api/me').length,3);
    m.data.respond = url=>url.pathname==='/api/me' && json({userId:29,roleCode:'customer'});
    await m.tick(1999);
    assert.equal(m.paths('/api/me').length,3);
    await m.tick(1);
    assert.equal(publicFeed.closed,true);
    assert.deepEqual(m.sources.filter(s=>!s.closed).map(s=>s.url),['/api/events?scope=storefront&expectedUserId=29']);
    m.source().onopen();
    await m.tick(10000);
    assert.equal(m.paths('/api/me').length,4);
    assert.equal(m.paths('/api/me/cart').at(-1).options.headers['X-Expected-User'],'29');
});

test('身份重试随隐藏、离线和离页取消，401 保持访客身份不再轮询登录',async t => {
    const m = await shop(t,1,{respond:url=>url.pathname==='/api/me' && json({},503)});
    assert.deepEqual(m.ids(),[1]);
    m.visible(false);
    assert.equal(m.timers.size,0);
    await m.tick(30000);
    assert.equal(m.paths('/api/me').length,1);
    m.visible(true);
    await settle();
    m.context.navigator.onLine=false;
    m.window.dispatchEvent(new Event('offline'));
    assert.equal(m.timers.size,0);
    m.context.navigator.onLine=true;
    m.window.dispatchEvent(new Event('online'));
    await settle();
    m.window.dispatchEvent(new Event('pagehide'));
    assert.equal(m.timers.size,0);
    m.data.respond=null;
    m.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    await settle();
    m.source().onopen();
    await m.tick(120000);
    assert.equal(m.paths('/api/me').length,4);
    assert.equal(m.source().url,'/api/events?scope=catalog');
});

test('访客与管理员只收公开目录',async t => {
    for (const account of [null,{userId:19,roleCode:'admin'}]) {
        const m = await shop(t,1,{respond:url=>url.pathname==='/api/me' &&
            (account ? json(account) : json({},401))});
        assert.deepEqual(m.sources.map(s=>s.url),['/api/events?scope=catalog']);
        assert.equal(m.paths('/api/me/cart').length,0);
    }
});

test('旧版分页接口未返回分类时单独补读导航，不丢列表变化',async t => {
    const m = await shop(t,25);
    m.data.items.pop();
    m.data.respond = url => {
        if (url.searchParams.has('includeCategories')) {
            const plain = new URL(url);
            plain.searchParams.delete('includeCategories');
            return productApi(m.data.items,plain);
        }
    };
    await m.change();
    assert.equal(m.pages().at(-1).includeCategories,'true');
    assert.equal(m.paths('/products/categories').length,2);
    assert.equal(m.get('summary').textContent,'共 24 件商品');
    assert.equal(m.find('礼品'),undefined);
});

test('目录广播等待期间手动翻页无需等待，补读当前页并更新下架详情',async t => {
    const m = await shop(t,25,{random:()=>.5});
    m.source().change();
    await m.get('quick-next').click();
    assert.deepEqual(m.ids(),[25]);
    await m.results.querySelector('.quick-view').click();
    m.data.items.pop();
    m.source().change();
    await m.tick(359);
    assert.equal(m.pages().length,2);
    await m.tick(1);
    assert.deepEqual(m.pages().map(p=>p.page),['1','2','2','1']);
    assert.equal(m.paths('/products/categories').length,1);
    assert.equal(m.pages()[2].includeCategories,'true');
    assert.equal(m.pages()[3].includeCategories,undefined);
    assert.match(m.get('dialog').textContent,/已下架或不存在/);
    assert.equal(m.get('dialog').querySelector('.add'),null);
});

test('0、1、24、25 件的首末页、总数和按钮边界，分类导航覆盖下一页',async t => {
    for (const count of [0,1,24,25]) {
        const m = await shop(t,count);
        assert.deepEqual(m.pages(),[{page:'1',pageSize:'24',sort:'stock'}]);
        assert.equal(m.paths('/products/categories').length,1);
        assert.equal(m.get('summary').textContent,'共 '+count+' 件商品');
        assert.equal(m.ids().length,Math.min(24,count));
        assert.equal(m.get('catalog-pages').hidden,count<=24);
        assert.equal(m.get('page-prev').disabled,true);
        assert.equal(m.get('quick-next').disabled,count<=24);
        if (!count) assert.match(m.results.textContent,/没有找到/);
        await m.get('quick-next').click();
        if (count<=24) {
            assert.equal(m.pages().length,1);
            continue;
        }
        assert.ok(m.find('礼品'));
        assert.deepEqual(m.ids(),[25]);
        assert.equal(m.get('page-next').disabled,true);
        assert.equal(m.get('page-position').textContent,'第 2 / 2 页');
        assert.equal(m.location.search,'?page=2');
        await m.get('page-prev').click();
        assert.equal(m.ids().length,24);
        assert.equal(m.location.search,'');
        assert.equal(m.paths('/products/categories').length,1);
    }
});

test('1000 件同价商品跨 42 页逐笔对照，页码和快捷跳转不能越界',async t => {
    const m = await shop(t,1000,{query:'?sort=low',respond(url) {
        if (url.pathname.startsWith('/products/')) return productApi(products(1000).reverse().map(p=>({...p,unitPrice:2})),url);
    }});
    const seen = [];
    for (let n=1;n<=42;n++) {
        if (n>1) await m.get('page-next').click();
        assert.equal(m.get('page-position').textContent,'第 '+n+' / 42 页');
        assert.equal(m.ids().length,n===42 ? 16 : 24);
        seen.push(...m.ids());
    }
    assert.deepEqual(seen,Array.from({length:1000},(_,i)=>i+1));
    assert.equal(m.pages().length,42);
    for (const n of [0,43,1.5,'',42]) await m.jump(n);
    assert.equal(m.pages().length,42);
    await m.jump(20);
    const links = m.get('page-numbers').querySelectorAll('button');
    assert.deepEqual(links.map(b=>Number(b.textContent)),[1,18,19,20,21,22,42]);
    assert.equal(links[3].attrs['aria-current'],'page');
    assert.equal(links[3].disabled,true);
    await links.at(-1).click();
    assert.equal(m.pages().at(-1).page,'42');
    assert.equal(m.get('page-input').max,42);
    assert.equal(m.paths('/products/categories').length,1);
});

test('搜索、分类、库存和排序均回到首屏，保留已提交的组合条件',async t => {
    const m = await shop(t,200,{query:'?page=3'});
    await m.search('  文具 ');
    assert.equal(m.pages().at(-1).page,'1');
    await m.jump(2);
    await m.find('礼品').click();
    assert.equal(m.pages().at(-1).page,'1');
    assert.equal(m.find('礼品').attrs['aria-pressed'],'true');
    await m.jump(2);
    m.data.items[25].stockQty=0;
    m.get('in-stock').checked = true;
    await m.get('in-stock').onchange();
    assert.equal(m.pages().at(-1).page,'1');
    await m.jump(3);
    m.get('sort').value='high';
    await m.get('sort').onchange();
    assert.deepEqual(m.pages().at(-1),{page:'1',pageSize:'24',keyword:'文具',categoryId:'2',inStock:'1',sort:'high'});
    assert.deepEqual(m.ids(),Array.from({length:24},(_,i)=>28+i*4));
    assert.equal(m.get('summary').textContent,'共 87 件商品');
    assert.equal(m.paths('/products/categories').length,1);
    await m.search('A & B+% #');
    assert.equal(m.pages().at(-1).keyword,'A & B+% #');
    assert.equal(m.ids().length,0);
    await m.results.querySelector('button').click();
    assert.equal(m.pages().at(-1).inStock,undefined);
});

test('慢搜索与被取消的旧刷新均不能覆盖新筛选，提交中的分页按钮防重',async t => {
    const m = await shop(t,80);
    let release;
    m.data.respond = url => {
        if (url.pathname === '/products/page' && url.searchParams.get('keyword') === '日用') {
            return new Promise(resolve => { release = () => resolve(productApi(m.data.items,url)); });
        }
    };
    const old = m.search('日用');
    const signal = m.calls.at(-1).options.signal;
    await m.get('quick-next').click();
    assert.equal(m.pages().length,2);
    await m.search('文具');
    assert.ok(signal.aborted);
    release();
    await old;
    assert.equal(m.ids()[0],2);
    assert.equal(m.location.searchParams.get('keyword'),'文具');
    m.data.respond = url => url.pathname === '/products/page' &&
        new Promise(resolve => { release = () => resolve(productApi(m.data.items,url)); });
    await m.change();
    m.data.respond=null;
    await m.get('page-next').click();
    release();
    await settle();
    assert.equal(m.ids()[0],50);
    assert.equal(m.get('page-position').textContent,'第 2 / 2 页');
});

test('分类失败可单独重试，分页错误按原页重试，离线刷新保留列表并自动恢复',async t => {
    const m = await shop(t,25,{respond:url => url.pathname === '/products/categories' && json({},500)});
    assert.equal(m.ids().length,24);
    m.data.respond = url => url.pathname === '/products/page' && json({},500);
    await m.get('categories').querySelector('.category-retry').click();
    assert.ok(m.find('礼品'));
    assert.equal(m.pages().length,1);
    await m.get('quick-next').click();
    assert.equal(m.get('summary').textContent,'商品读取失败');
    assert.equal(m.get('catalog-pages').hidden,true);
    m.data.respond=null;
    await m.results.querySelector('button').click();
    assert.equal(m.pages().at(-1).page,'2');
    assert.deepEqual(m.ids(),[25]);
    m.data.respond = () => { throw new TypeError('offline'); };
    await m.change();
    assert.deepEqual(m.ids(),[25]);
    m.data.items.push(products(26)[25]);
    m.data.respond=null;
    await m.tick(2000);
    assert.deepEqual(m.ids(),[25,26]);
    assert.equal(m.get('summary').textContent,'共 26 件商品');
});

test('末页下架后按新总数直接补读，清空后回到第一页；分类和跳页草稿保持同步',async t => {
    const m = await shop(t,73,{query:'?page=4'});
    m.get('page-input').value='2';
    m.get('keyword').value='尚未提交';
    m.data.items=products(25);
    await m.change();
    assert.deepEqual(m.pages().map(p=>p.page),['4','4','2']);
    assert.equal(m.get('page-position').textContent,'第 2 / 2 页');
    assert.equal(m.location.search,'?page=2');
    assert.equal(m.get('page-input').value,'2');
    assert.equal(m.get('keyword').value,'尚未提交');
    assert.deepEqual(m.ids(),[25]);
    m.data.items.pop();
    await m.change();
    assert.equal(m.find('礼品'),undefined);
    assert.equal(m.ids().length,24);
    assert.equal(m.location.search,'');
    m.data.items=[];
    await m.change();
    assert.equal(m.get('summary').textContent,'共 0 件商品');
    assert.equal(m.get('quick-pages').hidden,true);
    assert.equal(m.get('catalog-pages').hidden,true);
    assert.match(m.results.textContent,/没有找到/);
});

test('越过末页补读未完成时改筛选，旧响应不可回退新搜索',async t => {
    const m = await shop(t,49,{query:'?page=3'});
    m.data.items.pop();
    let release;
    m.data.respond=url => {
        if (url.searchParams.get('page') === '2')
            return new Promise(resolve => {release = () => resolve(productApi(m.data.items,url));});
    };
    await m.change();
    await m.search('文具');
    release();
    await settle();
    assert.equal(m.get('page-position').textContent,'第 1 / 1 页');
    assert.equal(m.location.searchParams.get('page'),null);
    assert.equal(m.ids()[0],2);
});

test('详情商品移出当前页仍更新库存，暂时失败不判下架，404 才撤下购买入口',async t => {
    const m = await shop(t,25);
    const dialog = m.get('dialog');
    await m.results.querySelector('.quick-view').click();
    assert.equal(dialog.open,true);
    m.data.items[0].stockQty=0;
    await m.change();
    assert.equal(m.ids().includes(1),false);
    assert.equal(m.paths('/products/1').length,2);
    assert.match(dialog.textContent,/日用1/);
    assert.match(dialog.textContent,/暂时缺货/);
    assert.equal(dialog.querySelector('.add'),null);
    m.data.respond=url => url.pathname === '/products/1' && json({},503);
    await m.change();
    assert.match(dialog.textContent,/日用1/);
    assert.doesNotMatch(dialog.textContent,/下架/);
    m.data.respond=null;
    m.data.items[0].stockQty=1;
    await m.tick(2000);
    assert.match(dialog.textContent,/仅剩 1 件/);
    assert.ok(dialog.querySelector('.add'));
    m.data.items.shift();
    await m.change();
    assert.match(dialog.textContent,/已下架或不存在/);
    assert.equal(dialog.querySelector('.add'),null);
    await m.get('close').click();
    const n = m.paths('/products/1').length;
    await m.change();
    assert.equal(m.paths('/products/1').length,n);
});

test('关闭详情后打开另一商品，前一个商品的迟到 404 不影响新弹窗',async t => {
    const m = await shop(t,25);
    let release;
    m.data.respond=url => url.pathname === '/products/1' &&
        new Promise(resolve => {release = () => resolve(json({},404));});
    const first = m.results.querySelector('.quick-view').click();
    m.get('close').click();
    await m.results.querySelectorAll('.quick-view')[1].click();
    release();
    await first;
    assert.match(m.get('dialog').textContent,/文具2/);
    assert.doesNotMatch(m.get('dialog').textContent,/下架/);
});

test('离开页面时取消慢查询，返回后按原条件和页码重读，断线重连校准列表、分类与详情',async t => {
    const m = await shop(t,60,{query:'?categoryId=2&sort=high&inStock=1&page=2&detail=25'});
    assert.equal(m.pages().length,1);
    assert.match(m.get('dialog').textContent,/日用25/);
    assert.equal(m.location.searchParams.get('detail'),null);
    let release;
    m.data.respond = url => url.pathname === '/products/page' &&
        new Promise(resolve => {release=() => resolve(productApi(products(60),url));});
    const old = m.source();
    await m.change();
    const signal = m.paths('/products/page').at(-1).options.signal;
    m.window.dispatchEvent(new Event('pagehide'));
    assert.equal(old.closed,true);
    assert.ok(signal.aborted);
    m.data.respond=null;
    m.data.items.pop();
    m.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    await settle();
    m.source().onopen();
    release();
    await settle();
    await m.tick();
    assert.equal(m.get('summary').textContent,'共 35 件商品');
    assert.equal(m.pages().at(-1).page,'2');
    m.source().onerror();
    await m.tick(1600);
    m.data.items[24].stockQty=0;
    m.source().onopen();
    await m.tick();
    assert.match(m.get('dialog').textContent,/暂时缺货/);
    assert.equal(m.get('summary').textContent,'共 34 件商品');
    const bundled = m.pages().filter(p => p.includeCategories === 'true');
    assert.equal(bundled.length,1);
    assert.equal(m.paths('/products/categories').length + bundled.length,m.pages().length);
    assert.deepEqual(m.pages().at(-1),{categoryId:'2',inStock:'1',sort:'high',page:'2',pageSize:'24'});
});

test('加购期间收到的目录事件合并补读，列表、详情和购物车上限均可恢复',async t => {
    const m = await shop(t,25,{customer:true,query:'?page=2'});
    await m.results.querySelector('.quick-view').click();
    const dialog = m.get('dialog');
    let finish;
    m.data.respond = url => url.pathname === '/api/me/cart/25' &&
        new Promise(resolve => {finish=() => resolve(json(null,204));});
    const pending = dialog.querySelector('.add').click();
    await settle();
    const add = m.paths('/api/me/cart/25')[0];
    assert.equal(add.options.method,'POST');
    assert.equal(add.options.headers['X-Expected-User'],'17');
    assert.equal(m.results.querySelector('.add').disabled,true);
    await m.results.querySelector('.add').click();
    m.data.items[24].stockQty = 1;
    m.data.items[24].productName = '最新名称';
    m.data.cart=[{productId:25,quantity:1,stockQty:1}];
    m.source().change();
    await m.change();
    assert.equal(m.pages().length,1);
    finish();
    await pending;
    await m.tick(2000);
    assert.equal(m.paths('/api/me/cart/25').length,1);
    assert.equal(m.pages().length,2);
    assert.equal(m.pages().at(-1).page,'2');
    assert.match(m.results.textContent,/最新名称/);
    assert.match(dialog.textContent,/最新名称/);
    assert.match(dialog.textContent,/已加入购物车/);
    assert.equal(dialog.querySelector('.add').disabled,true);
    assert.equal(m.results.querySelector('.add').disabled,true);
    assert.equal(dialog.querySelector('.action').disabled,false);
    m.data.items[24].stockQty=3;
    await m.change();
    assert.equal(m.results.querySelector('.add').disabled,false);
    assert.equal(dialog.querySelector('.add').disabled,false);
    assert.doesNotMatch(dialog.textContent,/已达库存上限/);
});

test('目录慢响应跨过整次加购时不回写旧库存，并补读事件，不重复加购',async t => {
    const m = await shop(t,1,{customer:true});
    let release;
    m.data.respond = url => {
        if (url.pathname === '/products/page') {
            const old = productApi(m.data.items,url);
            return new Promise(resolve => {release=() => resolve(old);});
        }
        if (url.pathname === '/api/me/cart/1') {
            m.data.items[0].stockQty=1;
            m.data.cart=[{productId:1,quantity:1,stockQty:1}];
            return json(null,204);
        }
    };
    await m.change();
    assert.equal(m.pages().length,2);
    await m.results.querySelector('.add').click();
    release();
    await settle();
    assert.match(m.results.textContent,/已达上限/);
    m.data.respond=null;
    m.data.items[0].productName='加购后更新';
    await m.tick(2000);
    assert.equal(m.pages().length,3);
    assert.match(m.results.textContent,/加购后更新/);
    assert.equal(m.paths('/api/me/cart/1').length,1);
});

test('未登录加购后保留页码与筛选，回跳只恢复详情，不自动提交',async t => {
    const m = await shop(t,80,{query:'?keyword=文具&categoryId=2&sort=low&inStock=1&page=2'});
    const id = m.ids()[0];
    const url = m.location;
    await m.results.querySelector('.add').click();
    assert.equal(url.pathname,'/login.html');
    const target = new URL(url.searchParams.get('next'),url);
    assert.equal(target.pathname,'/shop.html');
    assert.deepEqual(Object.fromEntries(target.searchParams),{
        keyword:'文具',categoryId:'2',sort:'low',inStock:'1',page:'2',detail:String(id)
    });
    const returned = await shop(t,80,{query:target.search,customer:true});
    assert.equal(returned.get('dialog').dataset.id,String(id));
    assert.equal(returned.get('dialog').open,true);
    assert.equal(returned.location.searchParams.get('page'),'2');
    assert.equal(returned.calls.some(c=>c.options.method === 'POST'),false);
});

test('翻页途中离开，返回时重读目标页，迟到的旧响应不再生效',async t => {
    const m = await shop(t,25);
    let release;
    m.data.respond=url => new Promise(resolve => {release=() => resolve(productApi(products(25),url));});
    const pending=m.get('quick-next').click();
    m.window.dispatchEvent(new Event('pagehide'));
    m.data.respond=null;
    m.data.items.push(products(26)[25]);
    m.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    await settle();
    m.source().onopen();
    await m.tick();
    release();
    await pending;
    assert.deepEqual(m.pages().map(p=>p.page),['1','2','2']);
    assert.deepEqual(m.ids(),[25,26]);
    assert.equal(m.get('quick-prev').disabled,false);
    assert.equal(m.location.search,'?page=2');
});

test('默认排序缺货靠后，价格排序按价格跨库存状态排列，筛选在服务端分页前生效',async t => {
    const m = await shop(t,25);
    m.data.items[0].stockQty=0;
    await m.change();
    assert.deepEqual(m.ids(),Array.from({length:24},(_,i)=>i+2));
    await m.get('page-next').click();
    assert.deepEqual(m.ids(),[1]);
    assert.equal(m.results.querySelector('.add').disabled,true);
    m.get('sort').value='low';
    await m.get('sort').onchange();
    assert.deepEqual(m.ids().slice(0,7),[1,5,9,13,17,21,25]);
    m.get('in-stock').checked=true;
    await m.get('in-stock').onchange();
    assert.equal(m.ids().length,24);
    assert.equal(m.ids().includes(1),false);
    assert.equal(m.get('quick-next').disabled,true);
    assert.equal(m.get('summary').textContent,'共 24 件商品');
});

test('无效分类提示修正，不循环重试 400，清除条件后可以继续浏览',async t => {
    const m = await shop(t,25,{query:'?categoryId=bad',respond:url =>
        url.searchParams.get('categoryId') === 'bad' && json({},400)});
    assert.match(m.results.textContent,/查询条件无效/);
    await m.change();
    await m.tick(2100);
    assert.equal(m.pages().length,2);
    await m.find('全部商品').click();
    assert.equal(m.ids().length,24);
    assert.equal(m.location.search,'');
});

test('商品图和名称可独立打开详情，快速查看与旧链接保留入口，来源携带筛选和页码',async t=>{
    const m = await shop(t,100,{query:'?categoryId=2&sort=high&inStock=1&page=2'});
    const photo = m.results.querySelector('.photo'), name = m.results.querySelector('.name');
    assert.equal(photo.tag,'a');
    assert.equal(name.href,photo.href);
    const target = new URL(name.href,m.location);
    assert.equal(target.pathname,'/product.html');
    assert.equal(target.searchParams.get('productId'),photo.dataset.product);
    assert.equal(target.searchParams.get('from'),m.gogo.here());
    assert.match(m.results.querySelector('.shop-label').href,/^\/store\.html\?shopId=\d+/);
    await m.results.querySelector('.quick-view').click();
    assert.equal(m.get('dialog').querySelector('.full-detail').href,name.href);
    assert.match(m.get('dialog').querySelector('.shop-label').href,/^\/store\.html\?shopId=/);
});

const productRoute = {route:'/product.html',query:'?productId=1'};
const storeRoute = {route:'/store.html',query:'?shopId=10'};
const storeWithDetail = {...storeRoute,query:'?shopId=10&page=2&detail=1',customer:true};

test('GG-038 店铺资料持续挂起时，页外详情收到全量售罄通知仍及时关闭购买入口',async t=>{
    const m=await shop(t,76,storeWithDetail);
    const dialog=m.get('dialog');
    assert.deepEqual(m.ids(),[73,76]);
    m.data.respond=url=>url.pathname==='/products/shops/10' && new Promise(()=>{});
    m.data.items[0].stockQty=3;
    m.source().changeStock([1]);
    await m.tick();
    assert.match(dialog.textContent,/库存 3 件/);
    m.data.items[0].stockQty=0;
    await m.change();
    const immediate=dialog.textContent;
    await m.tick(100500);
    assert.match(dialog.textContent,/暂时缺货/);
    assert.match(immediate,/暂时缺货/);
    assert.equal(dialog.querySelector('.add'),null);
    assert.ok(m.calls.every(c=>(c.options.method || 'GET')==='GET'));
});

test('GG-038 店铺资料每次都比超时上限慢，全量回查仍独立显示当前页售罄',async t=>{
    const m=await shop(t,76,storeWithDetail);
    m.data.respond=url=>url.pathname==='/products/shops/10' && new Promise(resolve=>
        m.context.setTimeout(()=>resolve(json({shopId:10,shopName:'迟到店名'})),6000));
    m.data.items[72].stockQty=0;
    await m.change();
    const immediate=m.results.textContent;
    await m.tick(20000);
    assert.match(m.results.textContent,/已售罄/);
    assert.match(immediate,/已售罄/);
    assert.deepEqual(m.ids(),[76,73]);
    assert.equal(m.results.querySelectorAll('.add')[1].disabled,true);
    assert.ok(m.paths('/products/shops/10').length>2);
    assert.equal(m.get('store-name').textContent,'店铺0');
});

test('GG-038 店铺确认停业时取消未完成的分页，迟到数据不得恢复店铺和购买入口',async t=>{
    const m=await shop(t,76,storeWithDetail);
    let release,signal;
    m.data.respond=(url,options)=>{
        if (url.pathname==='/products/shops/10') return json({},404);
        if (url.pathname==='/products/page') {
            signal=options.signal;
            return new Promise(resolve=>{ release=()=>resolve(productApi(m.data.items,url)); });
        }
    };
    await m.change();
    assert.equal(signal.aborted,true);
    release();
    await settle();
    assert.deepEqual(m.ids(),[]);
    assert.match(m.results.textContent,/暂停营业/);
    assert.equal(m.get('dialog').open,false);
    assert.equal(m.get('store-intro').textContent,'');
});

test('GG-038 首屏店铺资料挂起也不能永久阻塞后续全量校准',async t=>{
    let signal;
    const m=await shop(t,76,{...storeWithDetail,respond:(url,options)=>{
        if (url.pathname==='/products/shops/10' && !signal) {
            signal=options.signal;
            return new Promise(()=>{});
        }
    }});
    assert.equal(signal.aborted,false);
    m.data.items[0].stockQty=0;
    m.source().change();
    await m.tick(20000);
    assert.equal(signal.aborted,true);
    assert.equal(m.get('store-name').textContent,'店铺0');
    assert.match(m.get('dialog').textContent,/暂时缺货/);
    assert.equal(m.get('dialog').querySelector('.add'),null);
});

test('GG-038 关闭挂起的快速查看会立即释放队列，下一次分页变化不用等超时',async t=>{
    const m=await shop(t,76,storeWithDetail);
    let signal;
    m.data.respond=(url,options)=>{
        if (url.pathname==='/products/1') {
            signal=options.signal;
            return new Promise(()=>{});
        }
    };
    m.source().changeStock([1]);
    await m.tick();
    m.get('close').click();
    assert.equal(signal.aborted,true);
    await settle();
    m.data.items[72].stockQty=2;
    m.source().changeStock([73]);
    await m.tick();
    assert.match(m.results.textContent,/库存 2 件/);
    assert.equal(m.get('dialog').open,false);
});

test('GG-038 纯库存按店铺分页和页外详情分别读取，分类与店铺资料只随全量通知更新',async t=>{
    const m=await shop(t,76,storeWithDetail);
    const reads=()=>[m.pages().length,m.paths('/products/1').length,m.paths('/products/shops/10').length];
    assert.deepEqual(reads(),[1,1,1]);
    m.data.items[0].stockQty=3;
    m.source().changeStock([1]);
    await m.tick();
    assert.deepEqual(reads(),[1,2,1]);
    m.data.items[72].stockQty=2;
    m.source().changeStock([73]);
    await m.tick();
    assert.deepEqual(reads(),[2,2,1]);
    assert.match(m.results.textContent,/库存 2 件/);
    assert.equal(m.pages().at(-1).shopId,'10');
    assert.equal(m.pages().at(-1).includeCategories,undefined);
    assert.ok(m.find('礼品'));
    m.source().changeStock([1,73]);
    await m.tick();
    assert.deepEqual(reads(),[3,3,1]);
    await m.change();
    assert.deepEqual(reads(),[4,4,2]);
    assert.equal(m.pages().at(-1).includeCategories,'true');
    assert.equal(m.paths('/products/categories').length,0);
});

for (const path of ['/products/page','/products/1','/products/shops/10','/products/categories']) {
    test('GG-038 静默读取 '+path+' 超时可取消，保留原范围重试并丢弃迟到结果',async t=>{
        const m=await shop(t,76,path==='/products/categories' ? {} : storeWithDetail);
        let release,signal;
        m.data.respond=(url,options)=>{
            if (path==='/products/categories' && url.pathname==='/products/page' && !signal)
                return json({items:products(24),total:76,page:1,pageSize:24});
            if (url.pathname!==path || signal) return;
            signal=options.signal;
            return {ok:true,json:()=>new Promise(resolve=>{ release=resolve; })};
        };
        const before=m.paths(path).length;
        m.data.items[72].stockQty=2;
        m.data.items[0].stockQty=1;
        if (path==='/products/page') m.source().changeStock([73]);
        else if (path==='/products/1') m.source().changeStock([1]);
        else m.source().change();
        await m.tick();
        assert.ok(signal && !signal.aborted);
        await m.tick(10000);
        assert.equal(signal.aborted,true);
        if (path==='/products/categories') {
            assert.equal(m.pages().length,3);
            assert.ok(m.find('礼品'));
        } else assert.equal(m.paths(path).length,before+2);
        if (path==='/products/page' || path==='/products/1') assert.equal(m.paths('/products/shops/10').length,1);
        release(path==='/products/page' ? {items:[products(73)[72]],page:2,pageSize:24,total:25} :
            path==='/products/shops/10' ? {shopId:10,shopName:'旧店名'} :
            path==='/products/categories' ? [] : products(1)[0]);
        await settle();
        if (path==='/products/1') assert.match(m.get('dialog').textContent,/仅剩 1 件/);
        if (path==='/products/page') assert.match(m.results.textContent,/库存 2 件/);
        if (path==='/products/shops/10') assert.equal(m.get('store-name').textContent,'店铺0');
        if (path==='/products/categories') assert.ok(m.find('礼品'));
        assert.ok(m.calls.every(c=>(c.options.method || 'GET')==='GET'));
    });
}

test('GG-038 商城只跳过整页无关的库存通知，合并中命中最后一张卡片仍回读',async t=>{
    const m=await shop(t,26);
    const before=m.calls.length;
    m.source().changeStock([25]);
    m.source().changeStock([26]);
    await m.tick();
    assert.equal(m.calls.length,before);
    m.data.items[23].stockQty=1;
    m.source().changeStock([24]);
    m.source().changeStock([26]);
    await m.tick();
    assert.equal(m.pages().length,2);
    assert.match(m.results.querySelectorAll('.stock')[23].textContent,/仅剩 1 件/);
});

test('GG-038 登录商城省略无关商品回查时同帧购物车与未读消息仍独立更新',async t=>{
    const m=await shop(t,25,{customer:true,header:true});
    const unread=m.paths('/api/me/conversations/unread').length;
    m.data.cart=[{productId:1,quantity:4,stockQty:4}];
    m.source().changeStock([25]);
    m.source().change('cart','messages');
    await m.tick(600);
    assert.equal(m.pages().length,1);
    assert.equal(m.paths('/api/me/conversations/unread').length,unread+1);
    assert.equal(m.results.querySelector('.add').disabled,true);
    m.data.items[0].stockQty=5;
    m.source().changeStock([1]);
    await m.tick();
    assert.equal(m.pages().length,2);
    assert.equal(m.results.querySelector('.add').disabled,false);
});

test('GG-038 同一个通知混合目录和私有主题时保守回查，私有主题不等待目录',async t=>{
    const m=await shop(t,25,{customer:true,random:()=>0.5});
    const carts=m.paths('/api/me/cart').length;
    m.source().changeStock([25],'catalog','cart');
    await m.tick();
    assert.equal(m.paths('/api/me/cart').length,carts+1);
    assert.equal(m.pages().length,1);
    await m.tick(240);
    assert.equal(m.pages().length,2);
});

test('GG-038 独立详情与店铺只忽略不在当前视图的正库存变化',async t=>{
    for (const route of [productRoute,storeRoute]) {
        const m=await shop(t,3,route);
        const before=m.calls.length;
        m.source().changeStock([2,3]);
        await m.tick();
        assert.equal(m.calls.length,before);
        m.data.items[0].stockQty=1;
        m.source().changeStock([1]);
        await m.tick();
        assert.match((m.results || m.get('detail-body')).textContent,/仅剩 1 件/);
    }
});

test('GG-038 恢复的页外商品在握手前下架，首轮校准必须移除快速查看的购买入口',async t=>{
    const m=await shop(t,26,{query:'?page=2&detail=1',beforeOpen:data=>data.items.shift()});
    assert.deepEqual(m.ids(),[26]);
    assert.equal(m.get('dialog').open,true);
    assert.match(m.get('dialog').textContent,/下架/);
    assert.equal(m.get('dialog').querySelector('.add'),null);
    assert.equal(m.paths('/products/1').length,1);
});

test('GG-038 快速查看的商品不在列表时仍要核对，关闭弹窗后不再回查它',async t=>{
    const m=await shop(t,25,{query:'?page=2&detail=1'});
    assert.deepEqual(m.ids(),[25]);
    const before=m.calls.length;
    m.source().changeStock([2]);
    await m.tick();
    assert.equal(m.calls.length,before);
    m.data.items[0].stockQty=1;
    m.source().changeStock([1]);
    await m.tick();
    assert.match(m.get('dialog').textContent,/仅剩 1 件/);
    m.get('close').click();
    const after=m.calls.length;
    m.source().changeStock([1]);
    await m.tick();
    assert.equal(m.calls.length,after);
});

test('GG-038 在错峰等待期间翻页，按新页判断库存通知是否相关',async t=>{
    const m=await shop(t,25,{random:()=>0.5});
    m.source().changeStock([25]);
    await m.jump(2);
    m.data.items[24].stockQty=1;
    await m.tick(360);
    assert.match(m.results.textContent,/仅剩 1 件/);
    m.source().changeStock([25]);
    await m.jump(1);
    await m.tick(360);
    assert.deepEqual(m.pages().map(q=>q.page),['1','2','2','1']);
});

test('GG-038 搜索尚未完成时不能用旧页排除变更，待搜索返回后按新条件补读',async t=>{
    const m=await shop(t,25);
    let release;
    m.data.respond=url=>url.pathname==='/products/page' && new Promise(resolve=>{
        release=()=>resolve(productApi(products(25),url));
    });
    const pending=m.search('日用25');
    m.data.items[24].stockQty=1;
    m.source().changeStock([25]);
    await m.tick();
    m.data.respond=null;
    release();
    await pending;
    await m.tick(2000);
    assert.deepEqual(m.ids(),[25]);
    assert.match(m.results.textContent,/仅剩 1 件/);
    m.source().changeStock([1]);
    await m.tick();
    assert.deepEqual(m.pages().map(q=>q.keyword),[undefined,'日用25','日用25']);
});

test('GG-038 首屏失败后无关通知也应恢复列表和详情，已确认的空结果无需重复请求',async t=>{
    for (const options of [{},productRoute]) {
        const m=await shop(t,2,{...options,respond:url=>
            ['/products/page','/products/1'].includes(url.pathname) && json({},503)});
        const root=m.results || m.get('detail-body');
        assert.match(root.textContent,/无法读取|读取失败/);
        m.data.respond=null;
        m.source().changeStock([99]);
        await m.tick();
        assert.match(root.textContent,/日用1/);
    }
    const m=await shop(t,2,{query:'?keyword=不存在'});
    assert.deepEqual(m.ids(),[]);
    m.source().changeStock([1]);
    await m.tick();
    assert.equal(m.pages().length,1);
});

test('GG-038 加购中暂缓的命中通知不会被后来的无关变更挤掉，也不重发加购',async t=>{
    const m=await shop(t,25,{customer:true});
    let finish;
    m.data.respond=url=>url.pathname==='/api/me/cart/1' &&
        new Promise(resolve=>{finish=()=>resolve(json(null,204));});
    const pending=m.results.querySelector('.add').click();
    await settle();
    m.data.items[0].stockQty=1;
    m.source().changeStock([1]);
    // 模拟加购请求跨过前台和静默目录的超时上限，目录保护不能取消或重发 POST。
    await m.tick(16000);
    assert.equal(m.pages().length,1);
    assert.equal(m.paths('/api/me/cart/1').length,1);
    assert.equal(m.paths('/api/me/cart/1')[0].options.method,'POST');
    assert.ok(!m.paths('/api/me/cart/1')[0].options.signal?.aborted);
    assert.equal(m.results.querySelector('.add').disabled,true);
    m.data.cart=[{productId:1,quantity:1}];
    finish();
    await pending;
    m.source().changeStock([25]);
    await m.tick(2000);
    assert.match(m.results.querySelector('.stock').textContent,/仅剩 1 件/);
    assert.equal(m.results.querySelector('.add').disabled,true);
    assert.equal(m.pages().length,2);
    assert.equal(m.paths('/api/me/cart/1').length,1);
});

test('GG-038 旧协议混合、异常编号或合并超限时不能漏掉下架和分类变化',async t=>{
    const m=await shop(t,25);
    m.data.items.pop();
    m.source().changeStock([26]);
    m.source().change();
    m.source().changeStock([27]);
    await m.tick();
    assert.equal(m.get('summary').textContent,'共 24 件商品');
    assert.equal(m.find('礼品'),undefined);
    m.data.items[0].stockQty=1;
    m.source().changeStock([26,'27']);
    await m.tick();
    assert.match(m.results.textContent,/仅剩 1 件/);
    m.data.items.shift();
    m.source().changeStock(Array.from({length:64},(_,i)=>i+101));
    m.source().changeStock([165]);
    await m.tick();
    assert.equal(m.get('summary').textContent,'共 23 件商品');
    assert.equal(m.ids()[0],2);
});

test('GG-038 精确通知与断线重连或定时校准同批时仍恢复漏掉的变更',async t=>{
    const m=await shop(t,1);
    m.source().changeStock([2]);
    m.source().onerror();
    await m.tick(1000);
    m.data.items[0].stockQty=1;
    m.source().changeStock([2]);
    m.source().onopen();
    await m.tick();
    assert.match(m.results.textContent,/仅剩 1 件/);
    m.data.items[0].stockQty=3;
    await m.tick(89880);
    m.source().changeStock([2]);
    await m.tick();
    assert.match(m.results.textContent,/库存 3 件/);
    assert.equal(m.paths('/products/categories').length,4);
});

test('独立详情只读目标商品，文字不解析 HTML，进店、咨询、库存、下架和重新上架实时更新',async t=>{
    const p = {...products(1)[0],description:'<img>说明\n第二行',specifications:'净重 230g',hasImage:true};
    const m = await shop(t,1,{...productRoute,respond:url=>url.pathname === '/products/1' && json(p)});
    const body = m.get('detail-body');
    assert.equal(m.paths('/products/1').length,1);
    assert.equal(body.querySelector('h1').textContent,p.productName);
    assert.equal(body.querySelector('.photo').querySelector('img').src,'/products/1/image?v=1');
    assert.ok(body.textContent.includes(p.description));
    assert.ok(body.textContent.includes(p.specifications));
    assert.equal(body.querySelectorAll('img').length,1);
    assert.equal(body.querySelector('.visit-shop').href,'/store.html?shopId=10');
    assert.equal(m.get('contact-shop').href,'/messages.html?channel=MERCHANT&productId=1');
    p.stockQty=0;
    await m.change();
    assert.match(body.textContent,/缺货|售罄/);
    assert.equal(body.querySelector('.add'),null);
    m.data.respond = url=>url.pathname === '/products/1' && json({},404);
    await m.change();
    assert.match(body.textContent,/下架/);
    assert.equal(body.querySelector('.buy-actions'),null);
    assert.doesNotMatch(body.textContent,/说明/);
    m.data.respond = undefined;
    await m.change();
    assert.ok(body.querySelector('.add'));
    assert.doesNotMatch(body.textContent,/undefined|null/);
    assert.deepEqual(m.pages(),[]);
    assert.equal(m.paths('/products/categories').length,0);
});

test('详情重试、登录回跳和原店铺列表返回，外站及非商城来源不得作为返回地址',async t=>{
    const from='/store.html?shopId=10&keyword=abc&page=3';
    const m=await shop(t,1,{...productRoute,query:'?productId=1&from='+encodeURIComponent(from),
        respond:url=>url.pathname==='/products/1' && json({},503)});
    const body=m.get('detail-body');
    assert.match(body.textContent,/读取失败/);
    m.data.respond=undefined;
    await body.querySelector('button').click();
    assert.equal(m.get('back-list').href,from);
    await body.querySelector('.add').click();
    const next=m.location.searchParams.get('next');
    const login=m.location;
    assert.equal(login.pathname,'/login.html');
    assert.equal(next,'/product.html?productId=1&from='+encodeURIComponent(from));
    assert.equal(m.gogo.destination(next).pathname,'/product.html');
    assert.equal(m.gogo.destination(from).pathname,'/store.html');
    assert.equal(m.paths('/api/me/cart/1').length,0);
    for (const bad of ['//elsewhere.test/shop.html','/admin.html','javascript:alert(1)']) {
        const invalid=await shop(t,1,{...productRoute,query:'?productId=1&from='+encodeURIComponent(bad)});
        assert.equal(invalid.get('back-list').href,'/shop.html');
    }
});

test('详情加购校验身份和存量，已达上限仍能直接购买，店主不能购买或咨询自己',async t=>{
    const m=await shop(t,1,{...productRoute,customer:true});
    const body=m.get('detail-body');
    m.data.cart=[{productId:1,stockQty:4,quantity:4}];
    m.data.respond=url=>url.pathname==='/api/me/cart/1' && json({},201);
    await body.querySelector('.add').click();
    assert.equal(m.paths('/api/me/cart/1')[0].options.headers['X-Expected-User'],'17');
    assert.equal(body.querySelector('.add').disabled,true);
    await body.querySelector('.action').click();
    assert.equal(m.location.href,'https://test.invalid/checkout.html?productId=1');
    m.data.respond=url=>url.pathname==='/api/me/shop' && json({shop:{shopId:10}});
    m.source().change('profile');
    await m.tick();
    assert.equal(body.querySelector('.action').disabled,true);
    assert.equal(m.get('contact-shop').hidden,true);
});

test('店铺所有请求含店铺范围，搜索、排序、仅有货、分页与实时刷新保留条件和返回位置',async t=>{
    const m=await shop(t,180,storeRoute);
    assert.equal(m.get('store-name').textContent,'店铺0');
    assert.equal(m.get('store-intro').textContent,'欢迎来店 <b>逛逛</b>');
    assert.equal(m.get('summary').textContent,'共 60 件商品');
    assert.ok(m.ids().every(id=>id%3===1));
    await m.find('礼品').click();
    await m.search('日用');
    m.get('sort').value='high';
    m.get('in-stock').checked=true;
    await m.get('sort').onchange();
    await m.get('page-next').click();
    await m.change();
    assert.equal(m.pages().at(-1).page,'2');
    assert.ok(m.pages().every(q=>q.shopId==='10'));
    assert.equal(m.paths('/products/categories').length,0);
    assert.deepEqual(Object.fromEntries(m.location.searchParams),{
        shopId:'10',categoryId:'2',keyword:'日用',inStock:'1',sort:'high',page:'2'});
    const target=new URL(m.results.querySelector('.name').href,m.location);
    assert.equal(target.searchParams.get('from'),m.gogo.here());
    await m.results.querySelector('.add').click();
    const next=new URL(m.location.searchParams.get('next'),m.location);
    assert.equal(next.pathname,'/store.html');
    assert.equal(next.searchParams.get('shopId'),'10');
    assert.equal(next.searchParams.get('page'),'2');
    assert.equal(next.searchParams.get('detail'),target.searchParams.get('productId'));
});

test('店铺暂停立即移除旧商品，恢复后重新加载，跨店返回的数据不能展示',async t=>{
    const m=await shop(t,4,storeRoute);
    assert.deepEqual(m.ids(),[1,4]);
    m.data.respond=url=>url.pathname==='/products/shops/10' && json({},404);
    await m.change();
    assert.deepEqual(m.ids(),[]);
    assert.match(m.results.textContent,/未营业|暂停|不存在/);
    assert.equal(m.get('store-intro').textContent,'');
    m.data.respond=undefined;
    await m.change();
    assert.deepEqual(m.ids(),[1,4]);
    const wrong=await shop(t,1,{...storeRoute,respond:url=>url.pathname==='/products/page' &&
        json({items:[products(2)[1]],pageSize:24,total:1,page:1,categories:[]})});
    assert.deepEqual(wrong.ids(),[]);
});

test('无效店铺和商品编号不能回退为全站商品请求',async t=>{
    for (const route of ['/store.html','/product.html']) {
        const m=await shop(t,2,{route,query:'?shopId=0&productId=../page'});
        assert.equal(m.calls.filter(c=>c.url.pathname.startsWith('/products')).length,0);
        assert.match((m.results||m.get('detail-body')).textContent,/无效|不存在/);
    }
});

test('店主资料暂时失败不能放开本店购买和咨询，确认新账号后可以恢复',async t=>{
    const m = await shop(t,1,{...productRoute,customer:true,
        respond:url=>url.pathname==='/api/me/shop' && json({shop:{shopId:10}})});
    const body=m.get('detail-body');
    assert.equal(body.querySelector('.action').disabled,true);
    m.data.respond=url=>url.pathname==='/api/me/shop' && json({},503);
    m.source().change('profile');
    await m.tick();
    assert.equal(body.querySelector('.add').disabled,true);
    assert.equal(body.querySelector('.action').disabled,true);
    assert.equal(m.get('contact-shop').hidden,true);
    assert.equal(m.location.pathname,'/product.html');
    m.data.respond=url=>url.pathname==='/api/me' && json({userId:29,roleCode:'customer'});
    await m.tick(1000);
    assert.equal(m.paths('/api/me/shop').at(-1).options.headers['X-Expected-User'],'29');
    assert.equal(body.querySelector('.action').disabled,false);
    assert.equal(m.get('contact-shop').hidden,false);
});

test('首次查店铺时身份已过期，暂停购买并停止旧会话，重新确认后恢复访客入口',async t=>{
    const m=await shop(t,1,{...productRoute,customer:true,
        respond:url=>url.pathname==='/api/me/shop' && json({},403)});
    assert.equal(m.get('detail-body').querySelector('.action').disabled,true);
    assert.equal(m.get('contact-shop').hidden,true);
    assert.equal(m.source().url,'/api/events?scope=catalog');
    m.data.respond=url=>url.pathname==='/api/me' && json({},401);
    await m.tick(1000);
    await m.get('detail-body').querySelector('.action').click();
    assert.equal(m.location.pathname,'/login.html');
});

test('较新的购物车库存到达后，迟到的详情和列表均不能撤销上限，随后补读新商品',async t=>{
    for (const route of [productRoute,{}]) {
        const m=await shop(t,1,{...route,customer:true});
        const view=m.results || m.get('detail-body');
        let release;
        m.data.respond=url=>{
            if (!['/products/1','/products/page'].includes(url.pathname)) return;
            const stale=productApi(products(1),url);
            return new Promise(resolve=>{release=()=>resolve(stale);});
        };
        await m.change();
        m.data.cart=[{productId:1,quantity:1,stockQty:1}];
        m.source().change('cart');
        await m.tick();
        assert.match(view.textContent,/仅剩 1 件/);
        assert.equal(view.querySelector('.add').disabled,true);
        release();
        await settle();
        assert.match(view.textContent,/仅剩 1 件/);
        assert.equal(view.querySelector('.add').disabled,true);
        m.data.respond=null;
        Object.assign(m.data.items[0],{productName:'新商品名称',stockQty:1});
        await m.tick(2000);
        assert.match(view.textContent,/新商品名称/);
        assert.equal(view.querySelector('.add').disabled,true);
    }
});

test('商城筛选进入店铺，再从店内分页返回商城，来路由页面保存且不进入商品查询',async t=>{
    const home=await shop(t,100,{query:'?keyword=日用&inStock=1&page=2'});
    const listing=home.gogo.here();
    const firstCard=home.results.querySelector('.shop-label');
    const target=new URL(firstCard.href,home.location);
    assert.equal(target.searchParams.get('from'),listing);
    const detail=new URL(home.results.querySelector('.name').href,home.location);
    const product=await shop(t,100,{...productRoute,query:detail.search});
    assert.equal(product.get('detail-body').querySelector('.visit-shop').href,firstCard.href);
    const store=await shop(t,100,{...storeRoute,query:target.search});
    await store.get('page-next').click();
    assert.equal(store.get('back-mall').href,listing);
    assert.equal(store.location.searchParams.get('from'),listing);
    assert.equal(store.pages().some(q=>'from' in q),false);
    const invalid=await shop(t,1,{...storeRoute,query:'?shopId=10&from=//external.example/shop.html'});
    assert.equal(invalid.get('back-mall').href,'/shop.html');
    assert.equal(invalid.location.searchParams.has('from'),false);
});

test('真实登录表单保留详情与店铺上下文，取消登录从店铺链接仅移除恢复弹窗参数',async ()=>{
    for (const path of ['/product.html?productId=1&from=%2Fstore.html%3FshopId%3D10',
        '/store.html?shopId=10&keyword=pen&page=3&detail=1']) {
        const login=page('/login.html?'+new URLSearchParams({next:path}),async url=>{
            assert.equal(url,'/api/session');
            return json({roleCode:'customer',userId:17,loginName:'test-customer'});
        });
        login.script('customer/login.js');
        login.get('loginName').value='test-customer';
        assert.equal(login.get('back').href,login.location.origin+path.replace('&detail=1',''));
        await login.get('auth').submit();
        assert.equal(login.redirects[0],login.location.origin+path);
    }
});

test('查看另一件商品不能截断先前的购物车回读，迟到的旧页也不能重新放开加购',async t=>{
    const m=await shop(t,2,{customer:true});
    let releasePage,releaseCart;
    m.data.respond=url=>{
        if (url.pathname==='/products/page') return new Promise(resolve=>{
            releasePage=()=>resolve(productApi(products(2),url));
        });
        if (url.pathname==='/api/me/cart') return new Promise(resolve=>{
            releaseCart=()=>resolve(json([{productId:1,stockQty:1,quantity:1},{productId:2,stockQty:2,quantity:2}]));
        });
    };
    await m.change();
    m.source().change('cart');
    await m.tick();
    m.data.items[1].stockQty=5;
    await m.results.querySelectorAll('.quick-view')[1].click();
    m.get('close').click();
    releaseCart();
    await settle();
    const stocks=()=>m.results.querySelectorAll('.stock').map(s=>s.textContent);
    assert.deepEqual(stocks(),['仅剩 1 件','库存 5 件']);
    releasePage();
    await settle();
    assert.deepEqual(stocks(),['仅剩 1 件','库存 5 件']);
    const [first,second]=m.results.querySelectorAll('.add');
    assert.equal(first.disabled,true);
    assert.equal(second.disabled,false);
    await first.click();
    assert.equal(m.paths('/api/me/cart/1').length,0);
});

for (const [scenario,listStock] of [
    ['列表已缺货，快速查看复核返回 503',0],
    ['列表先返回有货，快速查看稍后确认缺货',1]
]) {
    test(scenario+'，两处均拦截旧购买操作，补货后恢复',async t=>{
        const item={...products(1)[0],stockQty:1};
        const m=await shop(t,1,{customer:true,respond:url=>
            url.pathname.startsWith('/products/') && productApi([item],url)});
        assert.ok(m.paths('/api/me/cart').length);
        await m.results.querySelector('.quick-view').click();
        const dialog=m.get('dialog');
        const stocks=()=>[m.results,dialog].map(view=>view.querySelector('.stock').textContent);
        const controls=()=>[m.results.querySelector('.add'),dialog.querySelector('.add'),dialog.querySelector('.action')];
        const enabled=()=>controls().map(button=>Boolean(button && !button.disabled));
        assert.deepEqual(stocks(),['仅剩 1 件','仅剩 1 件']);
        assert.deepEqual(enabled(),[true,true,true]);
        // 模拟刷新前已进入事件队列的点击，按钮即使被替换也要按最新库存判断。
        const queued=controls().map(button=>button.onclick);
        let release;
        m.data.items[0].stockQty=listStock;
        m.data.respond=url=>{
            if (url.pathname==='/products/1') return new Promise(resolve=>{
                release=()=>resolve(listStock ? json({...item,stockQty:0}) : json({},503));
            });
            if (url.pathname==='/api/me/cart/1') return json(null,204);
        };
        await m.change();
        assert.equal(m.pages().length,2);
        assert.equal(stocks()[0],listStock ? '仅剩 1 件' : '暂时缺货');
        release();
        await settle();
        assert.equal(dialog.open,true);
        assert.equal(dialog.dataset.id,'1');
        assert.deepEqual(m.ids(),[1]);
        const displayed={stocks:stocks(),enabled:enabled()};
        for (const click of queued) await click();
        const posts=m.calls.filter(c=>c.options.method==='POST').map(c=>c.path);
        assert.deepEqual({...displayed,posts,path:m.location.pathname},{
            stocks:['暂时缺货','暂时缺货'],enabled:[false,false,false],posts:[],path:'/shop.html'
        });
        m.data.respond=null;
        m.data.items[0].stockQty=1;
        await m.change();
        await m.tick(2100);
        assert.deepEqual(stocks(),['仅剩 1 件','仅剩 1 件']);
        assert.deepEqual(enabled(),[true,true,true]);
    });
}
