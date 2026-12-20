const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json,settle} = require('./page.cjs');

const first = '/api/merchant/orders/page?limit=20';
const ready = first + '&state=TO_SHIP';
const cursor = id => 'cursor+/' + id + '=';
const next = id => '&cursor=' + encodeURIComponent(cursor(id));
const sale = orderId => ({
    orderId,createdAt:'2026-12-17T09:00:00',loginName:'buyer',orderStatus:'TO_SHIP',orderAmount:10,
    items:[{productName:'书'+orderId,quantity:1,salePrice:6},{productName:'笔'+orderId,quantity:2,salePrice:2}]
});
const batch = (items,more=false) => json({items,hasMore:more,nextCursor:more ? cursor(items.at(-1).orderId) : null});

async function merchant(respond,hash='#sales') {
    const calls = [];
    const p = page('/merchant.html'+hash,async (path,options) => {
        calls.push({path,options});
        return path === '/api/me' ? json({userId:7}) : respond(path,options);
    });
    for (const [,src] of p.html.matchAll(/<script src="\/assets\/js\/([^?"]+)/g)) {
        if (src !== 'common/ui.js') p.script(src);
    }
    p.get('manage').hidden = false;
    p.get('login').hidden = true;
    p.run('liveDesk.identify(7)');
    async function navigate(hash) {
        p.location.hash = hash;
        p.window.dispatchEvent(new Event('hashchange'));
        await settle();
    }
    await navigate(hash);
    const list = p.get('sale-list');
    const control = name => p.get('sales-'+name);
    return {...p,list,control,navigate,calls,ids:() => list.children.map(n => +n.dataset.orderId),
        click:name => control(name).click(),live:() => p.context.live('orders')};
}

test('GG-034 发货时会话失效立即隐藏商家订单，不能发送第二次发货',async ()=>{
    const m=await merchant(path=>path===first ? batch([sale(7)]) : json({},401));
    // 身份清理同步重置商品编辑器。补全测试 DOM 未解析的无 id 提交按钮。
    m.get('product').append(m.gogo.node('button','保存','submit'));
    const form=m.list.querySelector('.shipping-form');
    form.querySelector('input').value='ZX7';
    form.submit();
    await settle();
    assert.equal(m.calls.at(-1).options.headers['X-Expected-User'],'7');
    form.submit();
    await settle();
    assert.equal(m.calls.filter(c=>c.options.method==='PUT').length,1);
    assert.equal(m.get('manage').hidden,true);
    assert.equal(m.get('login').hidden,false);
    assert.equal(m.redirects.length,1);
});

test('连续 50 页保留同秒下单的 1000 笔订单及明细，翻页中新增订单不影响历史游标',async () => {
    const fixtures = Array.from({length:1000},(_,i) => sale(1000-i));
    const m = await merchant(path => {
        const token = new URL(path,'https://test.invalid').searchParams.get('cursor');
        const start = token ? fixtures.findIndex(item => cursor(item.orderId) === token)+1 : 0;
        return batch(fixtures.slice(start,start+20),start+20 < fixtures.length);
    });
    assert.equal(m.control('prev').disabled,true);
    assert.equal(m.control('latest').disabled,true);
    const seen = [];
    for (let i=0; i<50; ++i) {
        if (i) await m.click('next');
        assert.equal(m.calls.at(-1).path,first + (i ? next(seen.at(-1)) : ''));
        assert.equal(m.control('info').textContent,'第 '+(i+1)+' 页 · 本页 20 笔');
        assert.equal(m.list.children.length,20);
        for (const row of m.list.children) {
            const id = +row.dataset.orderId;
            seen.push(id);
            assert.deepEqual(row.querySelectorAll('p').map(p=>p.textContent),['书'+id+' × 1 · ¥6.00','笔'+id+' × 2 · ¥2.00']);
        }
        if (i === 1) fixtures.unshift(sale(1001));
    }
    assert.deepEqual(seen,Array.from({length:1000},(_,i) => 1000-i));
    assert.equal(m.control('next').disabled,true);
    await m.click('prev');
    assert.equal(m.ids()[0],40);
    await m.click('latest');
    assert.equal(m.ids()[0],1001);
    assert.ok(m.calls.every(c => c.options.headers['X-Expected-User'] === '7'));
});

test('可发货筛选重置游标，历史页 SSE 仅提示，回到最新仍保留筛选与按订单隔离的草稿',async () => {
    const pending = {...sale(7),refundStatus:'PENDING'};
    const dispute = {...sale(6),dispute:{status:'PENDING'}};
    const m = await merchant(path => {
        if (path === first) return batch([pending,dispute,sale(5)],true);
        if (path === ready) return batch([sale(5)],true);
        return batch([sale(3)]);
    });
    assert.equal(m.list.querySelectorAll('.shipping-form').length,1);
    const input = m.list.querySelector('.shipping-form input');
    input.value = '物流草稿5';
    input.oninput();
    await m.click('next');
    assert.equal(m.list.querySelector('input').value,'');
    await m.navigate(m.control('ready').hash);
    assert.equal(m.calls.at(-1).path,ready);
    assert.equal(m.control('ready').attrs['aria-current'],'page');
    assert.equal(m.list.querySelector('input').value,'物流草稿5');
    await m.click('next');
    assert.equal(m.calls.at(-1).path,ready+next(5));
    const n = m.calls.length;
    await m.live();
    assert.equal(m.calls.length,n);
    assert.match(m.control('changes').textContent,/回到最新/);
    assert.deepEqual(m.ids(),[3]);
    await m.click('latest');
    assert.equal(m.calls.at(-1).path,ready);
    assert.equal(m.control('changes').textContent,'');
    assert.equal(m.list.querySelector('input').value,'物流草稿5');
    await m.navigate(m.control('all').hash);
    assert.equal(m.calls.at(-1).path,first);
});

test('首页 SSE 插入和移出订单时保留物流草稿与焦点，不拼接过期行或提前使用新游标',async () => {
    let rows = [sale(3),sale(2)];
    const m = await merchant(() => batch(rows,true));
    const input = m.list.querySelector('input');
    input.value = '运单3';
    input.oninput();
    input.focus();
    rows = [sale(4),sale(3)];
    await m.live();
    assert.deepEqual(m.ids(),[4,3]);
    assert.equal(m.document.activeElement,input);
    assert.equal(m.list.children[1].querySelector('input'),input);
    rows = [sale(5),sale(4)];
    assert.equal(await m.live(),false);
    assert.deepEqual(m.ids(),[4,3]);
    assert.equal(input.value,'运单3');
    assert.match(m.control('changes').textContent,/保留/);
    rows = [sale(2),sale(1)];
    await m.click('next');
    assert.equal(m.calls.at(-1).path,first+next(3));
});

test('插入新订单且草稿所在订单状态变化时，下一页按实际展示的最后一笔继续',async () => {
    let rows = [sale(3),sale(2)];
    const m = await merchant(() => batch(rows,true));
    const input = m.list.querySelector('input');
    input.value = '运单3';
    input.oninput();
    input.focus();
    rows = [sale(4),{...sale(3),refundStatus:'PENDING'}];
    assert.equal(await m.live(),false);
    assert.deepEqual(m.ids(),[4,3]);
    assert.equal(m.list.children[1].querySelector('input'),input);
    assert.match(m.control('changes').textContent,/保留/);
    rows = [sale(2),sale(1)];
    await m.click('next');
    assert.equal(m.calls.at(-1).path,first+next(3));
    assert.deepEqual(m.ids(),[2,1]);
});

test('单号和客服链接走原精查，非本店返回空，去发货聚焦，确认后重新精查',async () => {
    const path = '/api/merchant/orders?orderId=42';
    let order = sale(42);
    const m = await merchant(url => {
        if (url === path) return json([order]);
        if (url === '/api/merchant/orders/42/ship') {
            order = {...order,orderStatus:'SHIPPED',trackingNo:'ZX42',shippedAt:order.createdAt};
            return json(null,204);
        }
        return json([]);
    },'#sales?orderId=42');
    assert.equal(m.calls[0].path,path);
    assert.deepEqual(m.ids(),[42]);
    assert.equal(m.control('next').hidden,true);
    m.control('filter').elements.orderId.value = '99';
    m.control('filter').submit();
    assert.equal(m.location.hash,'#sales?orderId=99');
    await m.navigate(m.location.hash);
    assert.equal(m.calls.at(-1).path,'/api/merchant/orders?orderId=99');
    assert.match(m.list.textContent,/没有找到本店订单/);
    await m.navigate('#sales?orderId=42&ship=1');
    const input = m.list.querySelector('input');
    assert.equal(m.document.activeElement,input);
    input.value = ' ZX42 ';
    input.oninput();
    m.list.querySelector('.shipping-form').submit();
    await settle();
    const put = m.calls.at(-2);
    assert.equal(put.path,'/api/merchant/orders/42/ship');
    assert.equal(put.options.method,'PUT');
    assert.equal(put.options.headers['X-Expected-User'],'7');
    assert.deepEqual(JSON.parse(put.options.body),{trackingNo:'ZX42'});
    assert.equal(m.calls.at(-1).path,path);
    assert.match(m.list.textContent,/物流单号 ZX42/);
    assert.equal(m.list.querySelector('.shipping-form'),null);
});

test('游标错误不推进页码，重试相同请求，空历史页可返回',async () => {
    let fail = true;
    const m = await merchant(path => path === first ? batch([sale(9)],true) :
        fail ? json({detail:'无效游标'},400) : batch([]));
    await m.click('next');
    assert.deepEqual(m.ids(),[9]);
    assert.equal(m.control('retry').hidden,false);
    assert.match(m.control('info').textContent,/第 1 页/);
    assert.match(m.control('changes').textContent,/无效游标/);
    fail = false;
    await m.click('retry');
    assert.equal(m.calls.at(-1).path,first+next(9));
    assert.match(m.list.textContent,/本页已无订单/);
    assert.equal(m.control('next').disabled,true);
    await m.click('prev');
    assert.deepEqual(m.ids(),[9]);
});

test('下一页请求防重，筛选切换后拒绝慢响应，重试时不复用旧游标',async () => {
    let finish;
    const m = await merchant(path => path === first ? batch([sale(9)],true) : path === ready ?
        batch([]) : new Promise(resolve => finish=resolve));
    const slow = m.click('next');
    await m.click('next');
    assert.equal(m.calls.length,2);
    await m.navigate('#sales?state=TO_SHIP');
    finish(batch([sale(8)]));
    await slow;
    assert.match(m.list.textContent,/暂无可发货订单/);
    assert.equal(m.control('prev').disabled,true);
    await m.click('ready');
    assert.equal(m.calls.at(-1).path,ready);
});

test('首页 SSE 请求晚于下一页返回时，不覆盖已打开的历史页',async () => {
    let finish;
    const m = await merchant((path,options) => {
        if (!options.method) return new Promise(resolve => finish=resolve);
        return path === first ? batch([sale(6)],true) : batch([sale(5)]);
    });
    const late = m.live();
    await m.click('next');
    finish(batch([sale(7)],true));
    assert.equal(await late,false);
    assert.deepEqual(m.ids(),[5]);
    assert.match(m.control('info').textContent,/第 2 页/);
    await m.live();
    assert.match(m.control('changes').textContent,/回到最新/);
});

test('发货时后台复核拒绝操作，显示原因并保留物流单号，不自动重复提交',async () => {
    const m = await merchant(path => path === first ? batch([sale(6)]) :
        json({detail:'退款处理中，暂停发货。'},409));
    const form = m.list.querySelector('.shipping-form');
    const input = form.querySelector('input');
    input.value = 'ZX6';
    input.oninput();
    form.submit();
    await settle();
    assert.match(m.list.textContent,/退款处理中/);
    assert.equal(input.value,'ZX6');
    assert.equal(input.disabled,false);
    assert.deepEqual(m.calls.map(c => c.path),[first,'/api/merchant/orders/6/ship']);
});

test('断网、重复游标和异常订单内容分别提示，允许重试并恢复首屏',async () => {
    let attempt = 0;
    const m = await merchant(path => {
        if (++attempt === 1) throw new TypeError('fetch failed');
        if (attempt === 2) return batch([{...sale(6),createdAt:null}]);
        if (path === first || attempt === 4) return batch([sale(6)],true);
        return batch([sale(5)]);
    });
    assert.match(m.control('changes').textContent,/连接失败/);
    await m.click('retry');
    assert.match(m.control('changes').textContent,/订单显示异常/);
    await m.click('retry');
    await m.click('next');
    assert.match(m.control('changes').textContent,/分页数据异常/);
    assert.deepEqual(m.ids(),[6]);
    await m.click('retry');
    assert.deepEqual(m.ids(),[5]);
    assert.equal(m.control('retry').hidden,true);
});
