const byId = id => document.getElementById(id);
const {node, icon, link, picture} = Gogo;
const results = byId('results');
const summary = byId('summary');
const search = byId('keyword');
const dialog = byId('dialog');
const only = byId('in-stock');
const sort = byId('sort');
const params = new URLSearchParams(location.search);
const busy = new Set();
let categoryId = params.get('categoryId') || '';
let keyword = params.get('keyword')?.trim() || '';
let rows = [], categories, activeRequest, detailRequest, toastTimer;
let identity, user, identityToken = 0, cartQuantities, detail, latestCart, customerStream;
const limitMessage = '已达库存上限，请到购物车查看';
const currency = new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
search.value = keyword;
only.checked = params.get('inStock') === '1';
if (['low','high'].includes(params.get('sort'))) sort.value = params.get('sort');

async function read(path, signal) {
    const response = await fetch(path, {signal,cache:'no-store'});
    if (!response.ok) throw Object.assign(new Error(), {status:response.status});
    return response.json();
}

// 角标、可加数量和库存使用同一次读取。过期响应不会覆盖较新的账户或购物车。
function readCart(expected) {
    const pending = Gogo.syncCart(expected).then(items => {
        if (expected !== user?.userId) return;
        // 同时加购不同商品时，较早的请求也要等最新角标同步完毕才能解锁。
        if (pending !== latestCart) return latestCart;
        if (items === undefined) return;
        cartQuantities = items && new Map(items.map(p => [p.productId, p.quantity]));
        if (items) updateStock(new Map(items.map(p => [p.productId, p.stockQty])));
        updateButtons();
        return Boolean(items);
    });
    latestCart = pending;
    return pending;
}
function updateStock(stock) {
    let changed = false;
    for (const p of rows) {
        if (stock.has(p.productId) && stock.get(p.productId) !== p.stockQty) {
            p.stockQty = stock.get(p.productId);
            changed = true;
        }
    }
    if (changed && !only.disabled) draw();
    if (detail && stock.has(detail.productId) && detail.stockQty !== stock.get(detail.productId)) {
        detail.stockQty = stock.get(detail.productId);
        showDetail(detail);
    }
}
function atLimit(p) {
    return p.stockQty <= 0 || cartQuantities?.get(p.productId) >= p.stockQty;
}
// 浏览公开商品不依赖登录。账号切换后重新同步角标和店主身份。
function refreshIdentity() {
    const token = ++identityToken;
    byId('toast').hidden = true;
    const status = byId('detail-status');
    if (status) status.textContent = '';
    identity = (async () => {
        let account;
        try { account = await read('/api/me'); }
        catch (error) { account = error.status === 401 ? null : undefined; }
        if (token !== identityToken) return;
        if (account?.userId !== user?.userId) {
            customerStream?.stop();
            customerStream = null;
            cartQuantities = null;
            Gogo.count();
        }
        user = account;
        Gogo.storeAccount(account);
        if (user?.roleCode === 'customer') {
            const [shopInfo] = await Promise.all([
                read('/api/me/shop').catch(() => null), readCart(user.userId)
            ]);
            if (token !== identityToken) return;
            user.shopId = shopInfo?.shop?.shopId;
            customerStream ??= Gogo.live('customer',async topics => {
                if (busy.size) return false;
                if (topics.has('profile')) return refreshIdentity();
                if (topics.has('cart') || topics.has('*')) {
                    const synced = await readCart(account.userId);
                    if (synced === false && account.userId === user?.userId) refreshIdentity();
                }
            });
        } else Gogo.count();
        updateButtons();
    })();
}
function filters() {
    const q = new URLSearchParams();
    if (keyword) q.set('keyword',keyword);
    if (categoryId) q.set('categoryId',categoryId);
    if (only.checked) q.set('inStock','1');
    if (sort.value !== 'stock') q.set('sort',sort.value);
    return q;
}
function storeFilters() {
    const q = filters();
    history.replaceState(null,'',location.pathname + (q.size ? '?' + q : ''));
}
function loginFor(id) {
    const q = filters();
    q.set('detail',id);
    location.href = Gogo.login('/shop.html?' + q);
}
function feedback(id, text) {
    if (dialog.open && dialog.dataset.id === String(id) && byId('detail-status')) {
        byId('detail-status').textContent = text;
        return;
    }
    const toast = byId('toast');
    clearTimeout(toastTimer);
    toast.textContent = text;
    toast.hidden = false;
    toastTimer = setTimeout(() => toast.hidden = true, 3200);
}
function updateButtons() {
    const admin = user?.roleCode === 'admin';
    const actions = dialog.querySelector('.buy-actions');
    if (actions) actions.hidden = admin;
    const contact = byId('contact-shop');
    if (contact) contact.hidden = Boolean(user && user.shopId === detail?.shopId);
    for (const button of document.querySelectorAll('[data-buy-id]')) {
        const own = String(user?.shopId) === button.dataset.shop;
        const pending = busy.has(button.dataset.buyId);
        const limited = button.classList.contains('add') &&
            cartQuantities?.get(Number(button.dataset.buyId)) >= Number(button.dataset.stock);
        const reason = own ? '本店商品' : admin ? '仅限顾客' : pending ? '处理中…' : limited ? '已达上限' : '';
        button.title = limited ? limitMessage : '';
        button.disabled = Boolean(reason);
        button.lastChild.textContent = reason || button.dataset.label;
        button.setAttribute('aria-label',(reason || button.dataset.label) + '，' + button.dataset.name);
    }
}
function buyButton(p, label, direct=false) {
    const button = node('button', null, direct ? 'action' : 'submit add');
    button.type = 'button';
    Object.assign(button.dataset,{buyId:p.productId,shop:p.shopId,name:p.productName,stock:p.stockQty,label});
    if (!direct) button.append(icon('cart'));
    button.append(node('span',label));
    button.onclick = () => purchase(p,direct);
    return button;
}

async function purchase(p, direct) {
    const id = String(p.productId);
    if (busy.has(id)) return;
    busy.add(id);
    updateButtons();
    try {
        const initial = user?.userId;
        await identity;
        if (initial && initial !== user?.userId) return feedback(id,'登录状态已变化，请重新确认。');
        if (user === null) return loginFor(id);
        if (!user) {
            refreshIdentity();
            return feedback(id,'无法确认账户，请稍后再试。');
        }
        if (user.roleCode !== 'customer' || user.shopId === p.shopId)
            return feedback(id,'请使用其他顾客账户购买。');
        if (direct) {
            location.href = '/checkout.html?productId=' + id;
            return;
        }
        const expected = user.userId;
        if (!cartQuantities && !await readCart(expected)) {
            return feedback(id,'购物车同步失败，请稍后重试。');
        }
        if (expected !== user?.userId) return feedback(id,'登录状态已变化，请重新确认。');
        if (atLimit(p)) return feedback(id,limitMessage);
        const response = await fetch('/api/me/cart/' + id, {
            method:'POST',headers:{'Content-Type':'application/json','X-Expected-User':String(expected)},
            body:JSON.stringify({quantity:1})
        });
        if (response.status === 401) return loginFor(id);
        if (!response.ok) {
            if (response.status === 403) refreshIdentity();
            const problem = await response.json().catch(() => ({}));
            return feedback(id, problem.detail || '加购失败，请核对账户和商品状态。');
        }
        if (expected !== user?.userId) return;
        const synced = await readCart(expected);
        if (synced === undefined || expected !== user?.userId) return;
        if (!synced) return feedback(id, '已加入购物车，数量同步失败，请到购物车查看。');
        feedback(id, atLimit(p) ? '已加入购物车 1 件。' + limitMessage : '已加入购物车 1 件');
    } catch {
        if (user?.roleCode === 'customer') {
            cartQuantities = null;
            Gogo.count();
        }
        feedback(id,'未收到加购结果，请先查看购物车，避免重复添加。');
    } finally {
        busy.delete(id);
        updateButtons();
    }
}
function numbers(p) {
    const info = node('div',null,'numbers');
    const price = node('strong',null,'price');
    price.append(node('small','¥'),currency.format(p.unitPrice));
    const stock = p.stockQty === 0 ? '暂时缺货' : p.stockQty === 1 ? '仅剩 1 件' : '库存 ' + p.stockQty + ' 件';
    info.append(price,node('span',stock,p.stockQty ? 'stock' : 'stock sold'));
    return info;
}
function shopLabel(p,details=false) {
    const label = node('div',p.shopName + (details ? ' · ' + p.categoryName : ''),'shop-label');
    label.prepend(icon('shop'));
    return label;
}
function card(p) {
    const item = node('article',null,'product-card');
    const image = picture(p,null,node('button',null,'photo'));
    const title = node('h2');
    const name = node('button',p.productName,'name');
    image.setAttribute('aria-label','查看' + p.productName + '详情');
    image.onclick = name.onclick = () => openDetail(p.productId);
    title.append(name);
    const info = numbers(p);
    if (p.stockQty > 0) info.append(buyButton(p,'加购'));
    else {
        const sold = node('button','已售罄','add submit');
        sold.disabled = true;
        info.append(sold);
    }
    item.append(image,title,shopLabel(p),info);
    return item;
}
function notice(message,label,action) {
    const box = node('div',null,'notice');
    box.append(node('p',message));
    if (label) {
        const control = node('button',label,'action');
        control.onclick = action;
        box.append(control);
    }
    results.replaceChildren(box);
}
function draw() {
    storeFilters();
    const shown = rows.filter(p => !only.checked || p.stockQty > 0);
    if (sort.value === 'stock') shown.sort((a,b) => Number(!a.stockQty) - Number(!b.stockQty));
    else shown.sort((a,b) => (a.unitPrice - b.unitPrice) * (sort.value === 'low' ? 1 : -1));
    summary.textContent = '找到 ' + shown.length + ' 件商品';
    if (!shown.length) {
        if (rows.length) return notice('匹配的 ' + rows.length + ' 件商品暂时缺货。','查看缺货商品',() => {
            only.checked = false;
            draw();
        });
        return notice('没有找到符合条件的商品','查看全部商品',() => {
            keyword = categoryId = search.value = '';
            only.checked = false;
            load();
        });
    }
    Gogo.reconcile(results,shown,p => p.productId,card);
    updateButtons();
}
function drawTabs(catalog) {
    const next = new Map([['','全部商品']]);
    for (const p of catalog) next.set(String(p.categoryId),p.categoryName);
    const nav = byId('categories');
    if (categories && JSON.stringify([...categories]) === JSON.stringify([...next])) {
        for (const btn of nav.children)
            btn.setAttribute('aria-pressed',String(btn.dataset.category === categoryId));
        return;
    }
    categories = next;
    nav.replaceChildren();
    for (const [id,name] of categories) {
        const tab = node('button',name,'tab');
        tab.dataset.category = id;
        tab.setAttribute('aria-pressed',String(categoryId === id));
        tab.onclick = () => { categoryId = id; keyword = search.value.trim(); load(); };
        nav.append(tab);
    }
}
async function load(silent = false) {
    if (silent && (busy.size || only.disabled)) return false;
    activeRequest?.abort();
    const request = new AbortController();
    activeRequest = request;
    const q = new URLSearchParams();
    if (keyword) q.set('keyword',keyword);
    if (categoryId) q.set('categoryId',categoryId);
    if (!silent) {
        storeFilters();
        summary.textContent = '正在读取商品…';
        notice('正在读取商品…');
        sort.disabled = only.disabled = true;
    }
    try {
        const matches = read('/products' + (q.size ? '?' + q : ''),request.signal);
        const [all,found] = await Promise.all([
            !q.size ? matches : categories && !silent ? null : read('/products',request.signal),matches
        ]);
        if (request.signal.aborted) return;
        if (silent && busy.size) return false;
        if (all) drawTabs(all);
        else for (const btn of byId('categories').children) {
            btn.setAttribute('aria-pressed',String(btn.dataset.category === categoryId));
        }
        if (silent && dialog.open && detail) {
            const current = all.find(p => p.productId === detail.productId);
            if (!current) {
                detail = null;
                const title = node('h2','此商品已下架或不存在');
                title.id = 'detail-title';
                byId('detail-body').replaceChildren(title);
            } else if (JSON.stringify(current) !== JSON.stringify(detail)) {
                detail = current;
                showDetail(current);
            }
        }
        if (silent && JSON.stringify(rows) === JSON.stringify(found)) return;
        rows = found;
        only.disabled = sort.disabled = false;
        draw();
    } catch {
        if (request.signal.aborted) return;
        if (silent) return false;
        sort.disabled = only.disabled = false;
        summary.textContent = '商品读取失败';
        notice('暂时无法读取商品，请稍后再试。','重新加载',() => load());
    }
}
async function openDetail(id) {
    detailRequest?.abort();
    detail = null;
    const request = new AbortController();
    detailRequest = request;
    const body = byId('detail-body');
    const title = node('h2','正在读取…');
    title.id = 'detail-title';
    body.replaceChildren(title);
    dialog.dataset.id = id;
    dialog.showModal();
    try {
        const p = await read('/products/' + id,request.signal);
        if (request.signal.aborted) return;
        updateStock(new Map([[p.productId,p.stockQty]]));
        detail = p;
        showDetail(p);
    } catch (error) {
        if (!request.signal.aborted) title.textContent = error.status === 404 ? '此商品已下架或不存在' : '商品详情读取失败';
    }
}
function showDetail(p) {
    const body = byId('detail-body');
    const title = node('h2',p.productName);
    title.id = 'detail-title';
    body.replaceChildren(picture(p),shopLabel(p,true),title,numbers(p));
    const actions = node('div',null,'buy-actions');
    const contact = link('/messages.html?channel=MERCHANT&productId=' + p.productId,'联系商家','messages','contact-shop');
    contact.id = 'contact-shop';
    actions.append(contact);
    if (p.stockQty > 0) {
        actions.append(link('/cart.html','查看购物车',null,'cart-link'),buyButton(p,'加入购物车'),buyButton(p,'立即购买',true));
    }
    const status = node('p');
    status.id = 'detail-status';
    status.setAttribute('role','status');
    body.append(actions,status);
    updateButtons();
}
dialog.addEventListener('close', () => { detailRequest?.abort(); detail = null; });
byId('close').onclick = () => dialog.close();
dialog.onclick = event => { if (event.target === dialog && !dialog.matches(':hover')) dialog.close(); };
byId('search').onsubmit = event => { event.preventDefault(); keyword = search.value.trim(); load(); };
only.onchange = sort.onchange = draw;

const slides = [
    ['日常好物，轻松购','从桌面到出行，挑选合心意的日用品'],
    ['整理桌面，轻松写','笔记本、文具与收纳，陪你专注每一天'],
    ['出门在外，轻松带','从布袋到雨伞，备好出行小物']
];
slides.forEach(([title,text],index) => {
    const dot = node('button');
    dot.setAttribute('aria-label',title);
    dot.setAttribute('aria-pressed',String(!index));
    dot.onclick = () => {
        document.querySelector('.banner').dataset.slide = index;
        document.querySelector('.slogan').textContent = title;
        document.querySelector('.banner p').textContent = text;
        for (const btn of byId('slides').children) btn.setAttribute('aria-pressed',String(btn === dot));
    };
    byId('slides').append(dot);
});
let away = false;
window.addEventListener('pagehide', () => { away = true; });
window.addEventListener('pageshow', event => {
    away = false;
    if (event.persisted) { refreshIdentity(); load(); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && !away) refreshIdentity(); });
refreshIdentity();
load();
Gogo.live('catalog',() => load(true));
const resume = params.get('detail');
if (/^\d+$/.test(resume || '')) openDetail(resume);
