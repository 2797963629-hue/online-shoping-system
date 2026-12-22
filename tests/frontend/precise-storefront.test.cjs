// GG-049 A 模式。真实执行商城渲染和 Gogo.live，DOM、时钟、EventSource 和 HTTP 由本地模拟。
// 每个页码有各自的登录身份和连接，只检查请求分布及可见结果，不测真实网络时延或并发容量。
const test = require('node:test');
const assert = require('node:assert/strict');
const {page,liveBrowser,json,settle} = require('./page.cjs');

const range = (first,last) => Array.from({length:last-first+1},(_,i)=>first+i);
const pages = range(1,42);
const categories = [{categoryId:1,categoryName:'文具'}];

async function storefront(t,numbers=pages) {
    // 1,000 件商品命中同一关键词，另有一件公开的非命中商品。
    const products = new Map(range(5001,6001).map(id=>[id,{
        productId:id,productName:id===6001 ? '其他商品' : 'pen-'+id,
        stockQty:5,unitPrice:3,shopId:10,shopName:'文具店',...categories[0]
    }]));
    const views = [], unexpected = [];
    t.after(()=>{
        for (const v of views) v.window.dispatchEvent(new Event('pagehide'));
        assert.deepEqual(unexpected,[]);
    });

    for (const number of numbers) {
        const userId = 7000+number;
        const reads = [];
        const route = '/shop.html?keyword=pen'+(number===1 ? '' : '&page='+number);
        const p = page(route,async (path,options)=>{
            const {pathname,searchParams:q} = new URL(path,'https://test.invalid');
            if ((options.method || 'GET')!=='GET') unexpected.push([number,options.method,path]);
            if (pathname==='/api/me') return json({userId,roleCode:'customer'});
            if (pathname==='/api/me/shop') return json({});
            if (pathname==='/api/me/cart') return json([]);
            if (pathname==='/api/me/conversations/unread') return json({unreadCount:0});
            reads.push(pathname);
            if (pathname==='/products/categories') return json(categories);
            if (pathname==='/products/page') {
                const n=Number(q.get('page')), size=Number(q.get('pageSize'));
                if (n!==number || size!==24 || q.get('keyword')!=='pen' || q.get('sort')!=='stock' ||
                    q.get('inStock')==='1')
                    unexpected.push([number,path]);
                const rows = [...products.values()]
                    .filter(p=>p.productName.includes(q.get('keyword')) && (q.get('inStock')!=='1' || p.stockQty>0))
                    .sort((a,b)=>Number(!a.stockQty)-Number(!b.stockQty) || a.productId-b.productId);
                return json({items:rows.slice((n-1)*size,n*size),page:n,pageSize:size,total:rows.length,
                    categories:q.get('includeCategories')==='true' ? categories : undefined});
            }
            if (/^\/products\/\d+$/.test(pathname)) {
                const row = products.get(Number(pathname.split('/').pop()));
                return row ? json(row) : json({},404);
            }
            unexpected.push([number,path]);
            return json({},404);
        },{useLive:true,header:true});
        const clock = liveBrowser(p);
        const cards = ()=>p.get('results').querySelectorAll('.product-card');
        const ids = ()=>cards().map(card=>Number(card.querySelector('.photo').dataset.product));
        views.push({...p,...clock,number,reads,cards,ids});
        p.script('customer/product-catalog.js');
    }
    await settle();
    const tick = ms=>Promise.all(views.map(v=>v.tick(ms)));
    const broadcast = ids=>views.forEach(v=>v.source().changeStock(ids));
    const reset = ()=>views.forEach(v=>{v.reads.length=0;});
    const readers = path=>views.flatMap(v=>v.reads.filter(p=>p===path).map(()=>v.number));
    for (const v of views) {
        assert.equal(v.source().url,'/api/events?scope=storefront&expectedUserId='+(7000+v.number));
        v.source().onopen();
    }
    await tick(120);
    assert.deepEqual(readers('/products/page'),numbers);
    for (const v of views) {
        assert.equal(v.cards().length,v.number===42 ? 16 : 24);
        assert.equal(v.get('results').hidden,false);
        assert.equal(v.get('summary').textContent,'共 1000 件商品');
    }
    reset();
    return {views,products,tick,broadcast,reset,readers,
        allIds:()=>views.flatMap(v=>v.ids()),
        readCount:()=>views.reduce((sum,v)=>sum+v.reads.length,0)};
}

test('GG-049 A 模式 42 页收到相同正库存通知，仅命中页回读并更新实际商品卡',async t=>{
    const s=await storefront(t);
    assert.deepEqual(s.allIds(),range(5001,6000));
    s.products.get(6001).stockQty=6;
    s.broadcast([6001]);
    await s.tick(600);
    assert.equal(s.readCount(),0,'关键词外的商品不应引起目录读取');

    assert.equal(s.views[20].cards()[19].querySelector('.stock').textContent,'库存 5 件');
    s.products.get(5500).stockQty=1;
    s.broadcast([5500]);
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),[21]);
    assert.equal(s.readCount(),1);
    const card=s.views[20].cards()[19];
    assert.equal(card.querySelector('.name').textContent,'pen-5500');
    assert.equal(card.querySelector('.stock').textContent,'仅剩 1 件');
    assert.equal(card.querySelector('.add').disabled,false);
    assert.equal(card.querySelector('.add').dataset.stock,'1');

    s.reset();
    for (const id of [5024,5025,5985,6000]) s.products.get(id).stockQty=3;
    s.broadcast([5024,5025]);
    s.broadcast([5025,5985,6000]);
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),[1,2,42]);
    assert.equal(s.readCount(),3);
    assert.deepEqual(s.allIds(),range(5001,6000));
    const changed=s.views.flatMap(v=>v.cards())
        .filter(c=>c.querySelector('.stock').textContent==='库存 3 件');
    assert.deepEqual(changed.map(c=>c.querySelector('.name').textContent),
        ['pen-5024','pen-5025','pen-5985','pen-6000']);
});

test('GG-049 售罄跨 42 页重排后按新位置和页外弹窗刷新，补货归位，下架清除旧入口',async t=>{
    const s=await storefront(t);
    const [first,second]=s.views, last=s.views.at(-1);
    await second.cards()[0].querySelector('.quick-view').click();
    const detail=second.get('dialog');
    assert.match(detail.textContent,/pen-5025/);
    s.reset();
    s.products.get(5024).stockQty=0;
    s.broadcast();
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),pages);
    assert.deepEqual(s.allIds(),[...range(5001,5023),...range(5025,6000),5024]);
    assert.equal(last.cards().at(-1).querySelector('.add').disabled,true);
    assert.match(last.cards().at(-1).textContent,/已售罄/);

    s.reset();
    s.products.get(5025).stockQty=2;
    s.broadcast([5025]);
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),[1]);
    assert.deepEqual(s.readers('/products/5025'),[2]);
    assert.equal(s.readCount(),2);
    assert.match(first.cards().at(-1).textContent,/库存 2 件/);
    assert.equal(detail.open,true);
    assert.match(detail.textContent,/库存 2 件/);

    s.reset();
    s.products.get(5024).stockQty=4;
    s.broadcast();
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),pages);
    assert.deepEqual(s.allIds(),range(5001,6000));
    assert.equal(first.cards().at(-1).querySelector('.add').disabled,false);
    assert.match(first.cards().at(-1).textContent,/库存 4 件/);

    s.reset();
    assert.equal(detail.querySelector('.buy-actions').querySelector('.add').disabled,false);
    s.products.delete(5025);
    s.broadcast();
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),pages);
    assert.deepEqual(s.allIds(),[...range(5001,5024),...range(5026,6000)]);
    assert.equal(last.cards().length,15);
    for (const v of s.views) assert.equal(v.get('summary').textContent,'共 999 件商品');
    assert.match(detail.textContent,/已下架/);
    assert.equal(detail.querySelector('.buy-actions'),null);
    assert.equal(detail.querySelector('.add'),null);
});

test('GG-049 断流校准和重新握手分别追回漏掉的售罄与下架，恢复后按新页精准过滤',async t=>{
    const s=await storefront(t,[1,2,42]);
    const [first,second,last]=s.views;
    const old=s.views.map(v=>v.source());
    for (const source of old) source.onerror();
    await s.tick(1000);
    assert.deepEqual(s.readers('/products/page'),[1,2,42]);
    assert.ok(old.every(source=>source.closed));
    s.reset();

    // 等断流时的即时回查结束后再售罄。尚未握手，必须靠断流期间的定时校准。
    s.products.get(5024).stockQty=0;
    await s.tick(9000);
    assert.equal(s.readCount(),0);
    await s.tick(120);
    assert.deepEqual(s.readers('/products/page'),[1,2,42]);
    assert.equal(first.ids().at(-1),5025);
    assert.equal(second.ids()[0],5026);
    assert.equal(last.ids().at(-1),5024);
    assert.equal(last.cards().at(-1).querySelector('.add').disabled,true);
    s.reset();

    // 旧连接的迟到事件无效。新连接只握手，不补发任何 change。
    s.products.delete(5025);
    for (const source of old) source.change();
    await s.tick(600);
    assert.equal(s.readCount(),0);
    for (const v of s.views) v.source().onopen();
    await s.tick(120);
    assert.deepEqual(s.readers('/products/page'),[1,2,42]);
    assert.equal(first.ids().at(-1),5026);
    assert.equal(second.ids()[0],5027);
    assert.equal(last.cards().length,15);
    assert.equal(last.get('summary').textContent,'共 999 件商品');
    s.reset();
    s.products.get(5026).stockQty=1;
    s.broadcast([5026]);
    await s.tick(600);
    assert.deepEqual(s.readers('/products/page'),[1]);
    assert.match(first.cards().at(-1).textContent,/仅剩 1 件/);
});
