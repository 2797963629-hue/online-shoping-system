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
    const matches = items.filter(p =>
        (!q.has('keyword') || p.productName.includes(q.get('keyword'))) &&
        (!q.has('categoryId') || p.categoryId === Number(q.get('categoryId'))) &&
        (q.get('inStock') !== '1' || p.stockQty > 0));
    matches.sort((a,b) => (sort === 'stock' ? Number(!a.stockQty) - Number(!b.stockQty) :
        (a.unitPrice-b.unitPrice)*(sort === 'low' ? 1 : -1)) || a.productId-b.productId);
    const data = {items:matches.slice((page-1)*pageSize,page*pageSize),page,pageSize,total:matches.length};
    if (q.get('includeCategories') === 'true') {
        data.categories = [...new Map(items.map(p => [p.categoryId,p.categoryName]))]
            .map(([categoryId,categoryName]) => ({categoryId,categoryName}));
    }
    return json(data);
}

// 运行真实的 Gogo.live、商品页以及购物车交互，只有 IO、时钟和 DOM 由测试提供。
async function shop(t,n,{query='',customer=false,respond,random,header=false}={}) {
    const calls = [],unexpected = [];
    const data = {items:products(n),cart:[],respond};
    const p = page('/shop.html'+query,async (path,options) => {
        const url = new URL(path,'https://test.invalid/');
        calls.push({path,url,options});
        if (url.pathname === '/products') unexpected.push(path);
        const override = await data.respond?.(url,options);
        if (override) return override;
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
    p.script('customer/product-catalog.js');
    await settle();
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
    await m.tick(1399);
    assert.equal(m.pages().length,1);
    await m.tick(1);
    assert.equal(m.pages().length,2);
    assert.equal(m.pages().at(-1).includeCategories,'true');
    assert.equal(m.paths('/api/me/cart').length,carts+1);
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
    await m.tick(1520);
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
    await m.tick(1519);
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
    await right.tick(1520);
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
    await m.results.querySelector('.photo').click();
    m.data.items.pop();
    m.source().change();
    await m.tick(1519);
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
    await m.results.querySelector('.photo').click();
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
    const first = m.results.querySelector('.photo').click();
    m.get('close').click();
    await m.results.querySelectorAll('.photo')[1].click();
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
    await m.results.querySelector('.photo').click();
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
    m.context.location = {get href(){return url.href;}, set href(path){url.href=new URL(path,url).href;}};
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
