const byId = id => document.getElementById(id);
const {node, icon, link, picture} = Gogo;
const results = byId('results');
const summary = byId('summary');
const search = byId('keyword');
const dialog = byId('dialog');
const only = byId('in-stock');
const sort = byId('sort');
const params = new URLSearchParams(location.search);
const standalone = location.pathname === '/product.html';
const storePage = location.pathname === '/store.html';
const shopId = storePage ? params.get('shopId') : null;
const productId = standalone ? params.get('productId') : null;
const resume = params.get('detail');
const validId = value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const detailId = () => standalone ? productId : dialog.open ? dialog.dataset.id : null;
const body = byId('detail-body');
let busy = new Set();
const pageSize = 24;
const pageInput = byId('page-input');
const pageNote = byId('page-note');
const numbersBar = byId('page-numbers');
const initialPage = Number(params.get('page'));
let pageNumber = Number.isInteger(initialPage) && initialPage > 0 && initialPage <= 2147483647 ? initialPage : 1;
let pageCount = 0, pageKey, loading = false, categoryRequest, pageReady = false;
let purchaseVersion = 0, stockSequence = 0;
const latestStock = new Map();
let categoryId = params.get('categoryId') || '';
let keyword = params.get('keyword')?.trim() || '';
let rows = [], categories, activeRequest, detailRequest, toastTimer;
let storeInfo, storeRequest;
let identity, user, identityToken = 0, cartQuantities, detail, latestCart, catalogStream;
let identityRetry, identityFailures = 0, identityReady = false;
const limitMessage = '已达库存上限，请到购物车查看';
const currency = new Intl.NumberFormat('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
// 最多保留“商城 → 店铺 → 商品”两级来源。仅接受同源列表，避免嵌套回跳和弹窗重复打开。
const from = Gogo.destination(params.get('from'));
const fromStore = from.pathname === '/store.html' && validId(from.searchParams.get('shopId'));
const mall = fromStore ? Gogo.destination(from.searchParams.get('from')) : from;
function mallPath() {
    const query = new URLSearchParams();
    const source = !storePage && !standalone ? filters() : mall.pathname === '/shop.html' ? mall.searchParams : null;
    for (const name of ['keyword','categoryId','inStock','sort','page']) {
        if (source?.has(name)) query.set(name,source.get(name));
    }
    return '/shop.html' + (query.size ? '?' + query : '');
}
function storePath(id) {
    const query = new URLSearchParams({shopId:id});
    const home = mallPath();
    if (home !== '/shop.html') query.set('from',home);
    return '/store.html?' + query;
}
if (standalone) {
    const back = byId('back-list');
    back.href = mallPath();
    if (from.pathname === '/shop.html' || fromStore) {
        from.searchParams.delete('detail');
        if (fromStore) back.href = from.pathname + from.search;
        back.replaceChildren(icon('right'),fromStore ? '返回店铺' : '返回商品列表');
    }
} else {
    if (storePage) byId('back-mall').href = mallPath();
    search.value = keyword;
    only.checked = params.get('inStock') === '1';
    if (['low','high'].includes(params.get('sort'))) sort.value = params.get('sort');
}

async function read(path, signal, headers) {
    const response = await fetch(path, {signal,headers,cache:'no-store'});
    if (!response.ok) throw Object.assign(new Error(), {status:response.status});
    return response.json();
}

// 只限制公开目录 GET，包含响应正文。超时取消本次网络读取，保留外层请求的身份，
// 让静默失败回到原队列重试；切页、关弹窗和离页则由外层主动取消。
async function readCatalog(request, silent, start) {
    const network = new AbortController();
    const cancel = () => network.abort();
    request.signal.addEventListener('abort',cancel,{once:true});
    const timer = setTimeout(cancel,silent ? 5000 : 15000);
    try {
        const cancelled = new Promise((_,reject) => {
            network.signal.addEventListener('abort',() => reject(network.signal.reason),{once:true});
        });
        return await Promise.race([start(network.signal),cancelled]);
    } catch (error) {
        cancel(); // 并行读取分页和店铺资料时，同时结束仍在等待的另一项。
        throw error;
    } finally {
        clearTimeout(timer);
        request.signal.removeEventListener('abort',cancel);
    }
}

// 角标、可加数量和库存使用同一次读取。过期响应不会覆盖较新的账户或购物车。
function readCart(expected) {
    const sequence = ++stockSequence;
    const pending = Gogo.syncCart(expected).then(items => {
        if (expected !== user?.userId) return;
        // 同时加购不同商品时，较早的请求也要等最新角标同步完毕才能解锁。
        if (pending !== latestCart) return latestCart;
        if (items === undefined) return;
        cartQuantities = items && new Map(items.map(p => [p.productId, p.quantity]));
        if (items) {
            checkStock(items,sequence,true);
            updateStock();
        }
        updateButtons();
        return Boolean(items);
    });
    latestCart = pending;
    return pending;
}
// 目录、详情和购物车独立回读，按商品比较发起顺序，避免查看另一商品时丢弃整批库存。
function checkStock(items,sequence,cart=false) {
    const visible = new Set(rows.map(p => p.productId));
    for (const id of latestStock.keys()) {
        if (!visible.has(id) && detail?.productId !== id && !cartQuantities?.has(id)) latestStock.delete(id);
    }
    let changed = false;
    for (const item of items) {
        if (item.stockQty == null) continue;
        const known = latestStock.get(item.productId);
        if (!known || sequence > known.sequence) {
            latestStock.set(item.productId,{sequence,quantity:item.stockQty});
        } else if (known.quantity !== item.stockQty) {
            item.stockQty = known.quantity;
            changed = true;
        }
    }
    // 用较新库存修正旧页后，还要重新核对排序、仅有货筛选和总数。
    if (changed && !cart) catalogStream?.request(['catalog']);
}
function currentStock(p) {
    return latestStock.get(p.productId)?.quantity ?? p.stockQty;
}
// 列表与快速查看可能先后成功，也可能只有一方成功，两处都使用同一件商品的最新读数。
function updateStock() {
    let changed = false, regroup = false;
    for (const p of rows) {
        const quantity = currentStock(p);
        if (quantity !== p.stockQty) {
            if (Boolean(p.stockQty) !== Boolean(quantity)) regroup = true;
            p.stockQty = quantity;
            changed = true;
        }
    }
    if (changed && !loading) draw();
    // 购物车或详情发现有货状态变化，重新取得服务端分组后的整页。
    if (regroup && (only.checked || sort.value === 'stock')) catalogStream?.request(['catalog']);
    if (detail && detail.stockQty !== currentStock(detail)) {
        detail.stockQty = currentStock(detail);
        showDetail(detail);
    }
}
function atLimit(p) {
    const quantity = currentStock(p);
    return quantity <= 0 || cartQuantities?.get(p.productId) >= quantity;
}
function subscribeCustomer(userId) {
    const stream = Gogo.live('storefront',async topics => {
        if (busy.size) return false;
        if (topics.has('profile')) refreshIdentity();
        if (topics.has('cart') || topics.has('*')) {
            const synced = await readCart(userId);
            if (synced === false && stream === catalogStream) {
                if (!topics.has('profile')) refreshIdentity();
                // 同账号的购物车可能单独短暂失败，保留回读任务。换号时旧队列随连接停止。
                return false;
            }
        }
    },{userId,catalogRefresh:syncCatalog});
    return stream;
}

function bindAccount(account) {
    if (account?.userId !== user?.userId || account?.roleCode !== user?.roleCode) {
        catalogStream?.stop();
        catalogStream = null;
        if (user) busy = new Set();
        cartQuantities = null;
        latestStock.clear();
        Gogo.count();
    } else if (account) account.shopId = user.shopId;
    user = account;
    Gogo.storeAccount(account);
    catalogStream ??= user?.roleCode === 'customer' ? subscribeCustomer(user.userId) : Gogo.live('catalog',syncCatalog);
}

// 公开目录始终可浏览。查不到店主身份时暂缓购买，避免把临时故障当成没有店铺。
function refreshIdentity() {
    clearTimeout(identityRetry);
    const token = ++identityToken;
    identityReady = false;
    updateButtons();
    byId('toast').hidden = true;
    const status = byId('detail-status');
    if (status) status.textContent = '';
    identity = (async () => {
        let account;
        try { account = await read('/api/me'); }
        catch (error) { account = error.status === 401 ? null : undefined; }
        if (token !== identityToken) return;
        bindAccount(account);
        if (account?.roleCode === 'customer') {
            try {
                const info = await read('/api/me/shop',undefined,Gogo.userHeaders(account.userId));
                if (token !== identityToken) return;
                account.shopId = info.shop?.shopId;
                identityReady = true;
            } catch (error) {
                if (token !== identityToken) return;
                if ([401,403].includes(error.status)) bindAccount(undefined);
            }
        } else identityReady = account !== undefined;
        if (identityReady) identityFailures = 0;
        else if (!away && !document.hidden && navigator.onLine) {
            const delay = Math.min(30000,1000 * 2 ** identityFailures++);
            identityRetry = setTimeout(refreshIdentity,delay + Math.floor(Math.random() * delay));
        }
        updateButtons();
    })();
}
function filters() {
    const q = new URLSearchParams();
    if (storePage) q.set('shopId',shopId);
    if (keyword) q.set('keyword',keyword);
    if (categoryId) q.set('categoryId',categoryId);
    if (only.checked) q.set('inStock','1');
    if (sort.value !== 'stock') q.set('sort',sort.value);
    if (pageNumber > 1) q.set('page',pageNumber);
    return q;
}
function listParams() {
    const q = filters();
    if (storePage && mallPath() !== '/shop.html') q.set('from',mallPath());
    return q;
}
function storeFilters() {
    const q = listParams();
    const path = location.pathname + (q.size ? '?' + q : '');
    if (path !== location.pathname + location.search) history.replaceState(null,'',path);
}
function loginFor(id) {
    if (standalone) {
        location.href = Gogo.login();
        return;
    }
    const q = listParams();
    q.set('detail',id);
    location.href = Gogo.login(location.pathname + '?' + q);
}
function feedback(id, text) {
    if (detailId() === String(id) && byId('detail-status')) {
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
    const status = byId('detail-status');
    if (detail && !atLimit(detail) && status?.textContent.endsWith(limitMessage)) {
        status.textContent = status.textContent.slice(0,-limitMessage.length);
    }
    const actions = body.querySelector('.buy-actions');
    if (actions) actions.hidden = admin;
    const contact = byId('contact-shop');
    if (contact) contact.hidden = !identityReady || admin || Boolean(user && user.shopId === detail?.shopId);
    for (const button of document.querySelectorAll('[data-buy-id]')) {
        const own = String(user?.shopId) === button.dataset.shop;
        const pending = busy.has(button.dataset.buyId);
        const limited = button.classList.contains('add') &&
            cartQuantities?.get(Number(button.dataset.buyId)) >= Number(button.dataset.stock);
        const reason = own ? '本店商品' : admin ? '仅限顾客' : !identityReady ? '核对中…' :
            pending ? '处理中…' : limited ? '已达上限' : '';
        button.title = !identityReady ? '正在核对账户，请稍候' : limited ? limitMessage : '';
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
    if (currentStock(p) <= 0) return feedback(id,'商品暂时缺货。');
    ++purchaseVersion;
    // 旧账号的请求可能跨越换号，结束时只释放自己的占用。
    const purchases = busy;
    purchases.add(id);
    updateButtons();
    let expected = user?.userId;
    const switched = () => purchases !== busy || expected !== user?.userId;
    try {
        await identity;
        if (expected && switched()) return feedback(id,'登录状态已变化，请重新确认。');
        if (!identityReady) return feedback(id,'正在核对账户，请稍后再试。');
        if (currentStock(p) <= 0) return feedback(id,'商品暂时缺货。');
        if (user === null) return loginFor(id);
        if (user.roleCode !== 'customer' || user.shopId === p.shopId)
            return feedback(id,'请使用其他顾客账户购买。');
        if (direct) {
            location.href = '/checkout.html?productId=' + id;
            return;
        }
        expected = user.userId;
        if (!cartQuantities && !await readCart(expected)) {
            if (switched()) return;
            return feedback(id,'购物车同步失败，请稍后重试。');
        }
        if (switched()) return;
        if (!identityReady || user.shopId === p.shopId) return feedback(id,'请重新核对购买账户。');
        if (atLimit(p)) return feedback(id,limitMessage);
        const response = await fetch('/api/me/cart/' + id, {
            method:'POST',headers:{'Content-Type':'application/json','X-Expected-User':String(expected)},
            body:JSON.stringify({quantity:1})
        });
        if (switched()) return;
        if (response.status === 401) return loginFor(id);
        if (!response.ok) {
            if (response.status === 403) refreshIdentity();
            const problem = await response.json().catch(() => ({}));
            if (switched()) return;
            return feedback(id, problem.detail || '加购失败，请核对账户和商品状态。');
        }
        const synced = await readCart(expected);
        if (synced === undefined || switched()) return;
        if (!synced) return feedback(id, '已加入购物车，数量同步失败，请到购物车查看。');
        feedback(id, atLimit(p) ? '已加入购物车 1 件。' + limitMessage : '已加入购物车 1 件');
    } catch {
        if (switched()) return;
        if (user?.roleCode === 'customer') {
            cartQuantities = null;
            Gogo.count();
        }
        feedback(id,'未收到加购结果，请先查看购物车，避免重复添加。');
    } finally {
        purchases.delete(id);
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
function shopLabel(p) {
    const label = link(storePath(p.shopId),p.shopName,'shop','shop-label');
    label.title = '进入' + p.shopName;
    label.append(icon('right'));
    return label;
}
function productLink(id) {
    return '/product.html?' + new URLSearchParams({productId:id,from:location.pathname + location.search});
}
function card(p) {
    const item = node('article',null,'product-card');
    const target = productLink(p.productId);
    const media = node('div',null,'card-media');
    const image = picture(p,null,link(target,null,null,'photo'));
    const quick = node('button','快速查看','quick-view');
    quick.prepend(icon('eye'));
    quick.setAttribute('aria-label','快速查看' + p.productName);
    quick.onclick = () => openDetail(p.productId);
    media.append(image,quick);
    const title = node('h2');
    const name = link(target,p.productName,null,'name');
    image.setAttribute('aria-label','查看' + p.productName + '详情');
    title.append(name);
    const info = numbers(p);
    if (p.stockQty > 0) info.append(buyButton(p,'加购'));
    else {
        const sold = node('button','已售罄','add submit');
        sold.disabled = true;
        info.append(sold);
    }
    item.append(media,title,shopLabel(p),info);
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
    if (!rows.length) {
        if (only.checked) return notice('没有找到有货的商品','查看全部库存状态',() => {
            only.checked = false;
            return load(1);
        });
        return notice('没有找到符合条件的商品','查看全部商品',() => {
            keyword = categoryId = search.value = '';
            return load(1);
        });
    }
    Gogo.reconcile(results,rows,p => p.productId,card);
    updateButtons();
}

function drawTabs() {
    const nav = byId('categories');
    const selected = button => button.setAttribute('aria-pressed',String(button.dataset.category === categoryId));
    const list = [['','全部商品'],...(categories || []).map(c => [String(c.categoryId),c.categoryName])];
    if (categories && nav.children.length === list.length && list.every(([id,name],i) =>
        nav.children[i].dataset.category === id && nav.children[i].textContent === name)) {
        for (const button of nav.children) selected(button);
        return;
    }
    nav.replaceChildren();
    for (const [id,name] of list) {
        const tab = node('button',name,'tab');
        tab.dataset.category = id;
        selected(tab);
        tab.onclick = () => {
            categoryId = id;
            keyword = search.value.trim();
            return load(1);
        };
        nav.append(tab);
    }
    if (!storePage && !categories && !categoryRequest) {
        const retry = node('button','分类读取失败，重试','category-retry');
        retry.onclick = () => readCategories();
        nav.append(retry);
    }
}

// 分类来自整个可见目录，筛选和翻页不再重读。分类失败不阻挡列表显示。
async function readCategories(silent=false) {
    if (categoryRequest) return false;
    const request = categoryRequest = new AbortController();
    try {
        const found = await readCatalog(request,silent,signal => read('/products/categories',signal));
        if (request.signal.aborted) return;
        if (!Array.isArray(found)) throw new Error();
        categories = found;
    } catch {
        if (!request.signal.aborted && silent) return false;
    } finally {
        if (categoryRequest === request) {
            categoryRequest = null;
            drawTabs();
        }
    }
}

function drawPages() {
    const key = pageNumber + '/' + pageCount;
    if (pageKey !== key) {
        pageKey = key;
        byId('quick-pages').hidden = pageCount === 0;
        byId('catalog-pages').hidden = pageCount < 2;
        byId('page-position').textContent = pageCount ? '第 ' + pageNumber + ' / ' + pageCount + ' 页' : '';
        pageInput.max = pageCount;
        numbersBar.replaceChildren();
        // 只生成首尾页和当前位置附近的页码，不随总页数扩张 DOM。
        const pages = new Set(pageCount ? [1,pageCount] : []);
        const start = Math.max(1,Math.min(pageNumber-2,pageCount-4));
        for (let n=start; n<=Math.min(pageCount,start+4); ++n) pages.add(n);
        let last = 0;
        for (const n of [...pages].sort((a,b) => a-b)) {
            if (n > last+1) numbersBar.append(node('span','…'));
            const button = node('button',n);
            button.setAttribute('aria-label','第 ' + n + ' 页');
            if (n === pageNumber) button.setAttribute('aria-current','page');
            button.onclick = () => go(n);
            numbersBar.append(button);
            last = n;
        }
    }
    results.setAttribute('aria-busy',String(loading));
    byId('quick-prev').disabled = byId('page-prev').disabled = loading || !pageCount || pageNumber <= 1;
    byId('quick-next').disabled = byId('page-next').disabled = loading || pageNumber >= pageCount;
    for (const button of numbersBar.querySelectorAll('button'))
        button.disabled = loading || Number(button.textContent) === pageNumber;
    pageInput.disabled = byId('page-go').disabled = loading || pageCount < 2;
}

function go(n) {
    if (loading || !Number.isInteger(n) || n < 1 || n > pageCount || n === pageNumber) return;
    return load(n,{scroll:true});
}
function showStore(info) {
    if (info.shopId !== Number(shopId)) throw new Error('店铺编号不一致');
    if (storeInfo?.shopName !== info.shopName) {
        byId('store-name').textContent = info.shopName;
        document.title = info.shopName + ' · 购go';
    }
    if (!storeInfo || storeInfo.introduction !== info.introduction)
        byId('store-intro').textContent = info.introduction || '';
    storeInfo = info;
    byId('filters').hidden = false;
}
function unavailableStore(message) {
    activeRequest?.abort();
    storeRequest?.abort();
    storeInfo = null;
    pageReady = false;
    rows = [];
    categories = [];
    pageCount = 0;
    if (dialog.open) dialog.close();
    document.title = '店铺主页 · 购go';
    byId('store-name').textContent = '店铺暂不可用';
    byId('store-intro').textContent = '';
    byId('filters').hidden = true;
    summary.textContent = pageNote.textContent = '';
    notice(message);
    drawPages();
}

// 已核实店铺的资料与商品各自更新。资料慢时先展示本店分页，明确停业时撤下所有入口。
async function refreshStore() {
    if (storeRequest) return false;
    const request = storeRequest = new AbortController();
    try {
        const info = await readCatalog(request,true,signal => read('/products/shops/' + shopId,signal));
        if (!request.signal.aborted) showStore(info);
    } catch (error) {
        if (request.signal.aborted) return;
        if (error.status !== 404) return false;
        unavailableStore('店铺暂停营业或不存在，请返回商城看看其他商品。');
    } finally {
        if (storeRequest === request) storeRequest = null;
    }
}

async function load(target, {silent=false,scroll=false,includeCategories=false,stockOnly=false}={}) {
    if (storePage && !validId(shopId)) return unavailableStore('店铺编号无效，请返回商城。');
    if (silent && (busy.size || activeRequest)) return false;
    activeRequest?.abort();
    const request = activeRequest = new AbortController();
    const before = purchaseVersion;
    const query = filters();
    // 店内分类与本店分页使用同一范围，不能回退到全站分类。
    if (storePage && !stockOnly) includeCategories = true;
    // 店铺停业时主动撤销分页，下一次营业通知应立即生效。仅商城合并读取的分类需要补读。
    const cancelled = () => includeCategories && !storePage ? false : undefined;
    query.set('pageSize',pageSize);
    query.set('sort',sort.value);
    if (includeCategories) query.set('includeCategories','true');
    if (!silent) {
        pageReady = false;
        loading = true;
        // 请求完成前离开商城，返回时也能继续用户刚选择的页码和筛选。
        pageNumber = target;
        storeFilters();
        pageInput.value = pageNote.textContent = '';
        drawTabs();
        drawPages();
        summary.textContent = '正在读取商品…';
        notice('正在读取商品…');
    }
    try {
        let number = target;
        let readStore = storePage && !storeInfo;
        for (;;) {
            const sequence = ++stockSequence;
            query.set('page',number);
            const [data,info] = await readCatalog(request,silent,signal => Promise.all([
                read('/products/page?' + query,signal),
                readStore ? read('/products/shops/' + shopId,signal) : null
            ]));
            if (request.signal.aborted) return cancelled();
            if (silent && (busy.size || before !== purchaseVersion)) return false;
            if (readStore) {
                showStore(info);
                readStore = false;
            }
            const {items,total,page} = data;
            if (!Number.isSafeInteger(total) || total < 0 || page !== number || data.pageSize !== pageSize ||
                !Array.isArray(items) || items.length !== Math.max(0,Math.min(pageSize,total-(page-1)*pageSize)))
                throw new Error('商品分页数据异常');
            if (storePage && items.some(p => p.shopId !== Number(shopId))) throw new Error('非本店商品');
            if (includeCategories) {
                if (Array.isArray(data.categories) || storePage) {
                    categories = Array.isArray(data.categories) ? data.categories : [];
                    drawTabs();
                } else {
                    // 滚动更新期间旧服务器可能只返回商品。
                    if (await readCategories(true) === false) return false;
                    if (request.signal.aborted || busy.size || before !== purchaseVersion) return false;
                }
                includeCategories = false;
                query.delete('includeCategories');
            }
            const count = Math.ceil(total/pageSize);
            // 下架可能让末页消失。按新总数直接回到末页，补读时仍受同一请求的取消信号保护。
            if (count && number > count) {
                number = count;
                continue;
            }
            pageCount = count;
            pageNumber = total ? number : 1;
            checkStock(items,sequence);
            rows = items;
            updateStock();
            storeFilters();
            const text = '共 ' + total + ' 件商品';
            if (summary.textContent !== text) summary.textContent = text;
            pageNote.textContent = total && target !== pageNumber ? '已返回最后一页' : '';
            draw();
            // 成功的空页也有确定的商品范围。读取失败或切换查询时不能沿用旧页。
            pageReady = true;
            if (scroll) {
                summary.focus({preventScroll:true});
                byId('filters').scrollIntoView({block:'start'});
            }
            return;
        }
    } catch (error) {
        if (request.signal.aborted) return cancelled();
        if (storePage && error.status === 404)
            return unavailableStore('店铺暂停营业或不存在，请返回商城看看其他商品。');
        // 用户改正查询条件前，重试 400 只会产生相同的错误。
        if (silent) return error.status === 400 ? undefined : false;
        rows = [];
        pageCount = 0;
        if (storePage && !storeInfo) byId('store-name').textContent = '店铺主页';
        summary.textContent = '商品读取失败';
        const message = error.status === 400 ? '查询条件无效，请检查后重试。' : '暂时无法读取商品，请稍后再试。';
        notice(message,'重新加载',() => load(target,{scroll}));
    } finally {
        if (activeRequest === request) {
            activeRequest = null;
            loading = false;
            drawPages();
        }
    }
}
function openDetail(id) {
    detailRequest?.abort();
    detail = null;
    const title = node('h2','正在读取…');
    title.id = 'detail-title';
    body.replaceChildren(title);
    if (!standalone) {
        dialog.dataset.id = id;
        if (!dialog.open) dialog.showModal();
    }
    return readDetail(false);
}

// 商品可能只是移到其他页或不再满足筛选。只有详情接口的 404 才能判定不可见。
async function readDetail(silent) {
    const id = detailId();
    if (!validId(id)) {
        if (standalone) {
            body.setAttribute('aria-busy','false');
            body.replaceChildren(node('h1','商品编号无效，请返回商城。','notice'));
        }
        return;
    }
    if (silent && detailRequest) return false;
    const request = detailRequest = new AbortController();
    const before = purchaseVersion;
    const sequence = ++stockSequence;
    const stale = () => request.signal.aborted || detailId() !== id;
    const editing = () => silent && (busy.size || before !== purchaseVersion);
    if (!silent) body.setAttribute('aria-busy','true');
    try {
        const p = await readCatalog(request,silent,signal => read('/products/' + id,signal));
        if (stale()) return;
        if (editing()) return false;
        if (p.productId !== Number(id) || (storePage && p.shopId !== Number(shopId)))
            throw Object.assign(new Error(),{status:404});
        checkStock([p],sequence);
        if (JSON.stringify(detail) !== JSON.stringify(p)) {
            detail = p;
            showDetail(p);
        }
        updateStock();
    } catch (error) {
        if (stale()) return;
        if (editing()) return false;
        const missing = error.status === 404;
        if (!missing && silent && detail) return false;
        detail = null;
        if (standalone) document.title = '商品详情 · 购go';
        const title = node('h2',missing ? '此商品已下架或不存在' : '商品详情读取失败','detail-note');
        title.id = 'detail-title';
        body.replaceChildren(title);
        if (!missing) {
            const retry = node('button','重新加载','action');
            retry.onclick = () => openDetail(id);
            body.append(retry);
            if (silent) return false;
        }
    } finally {
        if (detailRequest === request) {
            detailRequest = null;
            body.setAttribute('aria-busy','false');
        }
    }
}
function showDetail(p) {
    const message = byId('detail-status')?.textContent;
    const title = node(standalone ? 'h1' : 'h2',p.productName);
    title.id = 'detail-title';
    const actions = node('div',null,'buy-actions');
    const contact = link('/messages.html?channel=MERCHANT&productId=' + p.productId,'联系商家','messages','contact-shop');
    contact.id = 'contact-shop';
    if (!standalone) actions.append(contact);
    if (p.stockQty > 0) {
        actions.append(link('/cart.html','查看购物车',null,'cart-link'),buyButton(p,'加入购物车'),buyButton(p,'立即购买',true));
    }
    const status = node('p',message);
    status.id = 'detail-status';
    status.setAttribute('role','status');
    if (standalone) productPage(p,title,actions,contact,status);
    else {
        const seller = node('div',null,'detail-seller');
        seller.append(shopLabel(p),link(productLink(p.productId),'查看完整详情',null,'full-detail'));
        body.replaceChildren(picture(p),seller,title,numbers(p),actions,status);
    }
    updateButtons();
}
function productPage(p,title,actions,contact,status) {
    document.title = p.productName + ' · 购go';
    const overview = node('section',null,'product-overview');
    const photo = picture(p);
    photo.setAttribute('role','img');
    photo.setAttribute('aria-label',p.productName);
    if (p.hasImage) photo.firstElementChild.loading = 'eager';
    const info = node('div',null,'product-summary');
    const meta = node('div',null,'product-meta');
    meta.append(node('span',p.categoryName),node('span','商品编号 ' + p.productId));
    const seller = node('div',null,'product-store');
    const visit = link(storePath(p.shopId),'进店逛逛',null,'visit-shop');
    visit.append(icon('right'));
    seller.append(shopLabel(p),contact,visit);
    info.append(meta,title,numbers(p),actions,status,seller);
    overview.append(photo,info);
    const facts = node('div',null,'product-facts');
    for (const [heading,content] of [['商品介绍',p.description],['规格参数',p.specifications]]) {
        const section = node('section');
        section.append(node('h2',heading),content?.trim() ? node('p',content) : node('p','商家暂未填写','empty-copy'));
        facts.append(section);
    }
    body.replaceChildren(overview,facts);
}
if (!standalone) {
    dialog.addEventListener('close', () => {
        if (dialog.open) return;
        detailRequest?.abort();
        detail = null;
    });
    byId('close').onclick = () => dialog.close();
    dialog.onclick = event => { if (event.target === dialog && !dialog.matches(':hover')) dialog.close(); };
    byId('search').onsubmit = event => {
        event.preventDefault();
        keyword = search.value.trim();
        return load(1);
    };
    only.onchange = sort.onchange = () => load(1);
    byId('quick-prev').onclick = byId('page-prev').onclick = () => go(pageNumber-1);
    byId('quick-next').onclick = byId('page-next').onclick = () => go(pageNumber+1);
    byId('page-jump').onsubmit = event => {
        event.preventDefault();
        return go(Number(pageInput.value));
    };
}

const slides = [
    ['日常好物，轻松购','从桌面到出行，挑选合心意的日用品'],
    ['整理桌面，轻松写','笔记本、文具与收纳，陪你专注每一天'],
    ['出门在外，轻松带','从布袋到雨伞，备好出行小物']
];
if (byId('slides')) slides.forEach(([title,text],index) => {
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
let away = false, started = false;
// 只对正库存之间的数量变化判断相关性。错峰等待期间可能已经翻页或打开了另一件商品。
function stockTargets(stockIds) {
    if (!stockIds?.size || detailRequest) return;
    let list = false;
    if (!standalone) {
        if (!pageReady || loading || activeRequest || categoryRequest || !categories) return;
        for (const {productId:id} of rows) {
            if (!Number.isSafeInteger(id) || id <= 0) return;
            if (stockIds.has(id)) list = true;
        }
        if (!dialog.open) return {list,detail:false};
    }
    // 从旧链接恢复的快速查看可能不在当前页。
    const id = detailId();
    if (validId(id) && detail?.productId === Number(id)) return {list,detail:stockIds.has(detail.productId)};
}
async function syncCatalog(topics, stockIds) {
    if (away || busy.size) return false;
    const first = !started;
    started = true;
    const catalogOnly = !first && topics?.size === 1 && topics.has('catalog');
    const targets = catalogOnly && stockTargets(stockIds);
    if (targets) {
        // 库存仍为正数时，店铺资料、分类及排序范围不变。列表和详情各自按命中情况读取。
        const updates = await Promise.all([
            targets.list ? load(pageNumber,{silent:true,stockOnly:true}) : null,
            targets.detail ? readDetail(true) : null
        ]);
        if (updates.includes(false)) return false;
        return;
    }
    if (standalone) return readDetail(!first);
    const interrupted = loading && !activeRequest;
    const combined = catalogOnly && !interrupted && !categoryRequest;
    // 恢复链接的详情与首屏一起请求，不能沿用握手前读取的旧库存或购买入口。
    const restore = first && validId(resume) && (!storePage || validId(shopId));
    const updates = await Promise.all([
        combined || storePage ? null : readCategories(!first),
        storePage && storeInfo ? refreshStore() : null,
        load(pageNumber,{silent:!first && !interrupted,includeCategories:combined}),
        restore ? openDetail(resume) : dialog.open ? readDetail(true) : null
    ]);
    if (updates.includes(false)) return false;
}
// 标签隐藏期间其他窗口可能换号，恢复时先读身份，避免旧订阅抢先重连。
function suspendCatalog() {
    ++identityToken;
    clearTimeout(identityRetry);
    catalogStream?.stop();
    catalogStream = null;
}
window.addEventListener('pagehide', () => {
    away = true;
    suspendCatalog();
    for (const pending of [activeRequest,categoryRequest,detailRequest,storeRequest]) pending?.abort();
    activeRequest = categoryRequest = detailRequest = storeRequest = null;
});
window.addEventListener('pageshow', event => {
    away = false;
    if (event.persisted && !document.hidden) refreshIdentity();
});
document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspendCatalog();
    else if (!away) refreshIdentity();
});
window.addEventListener('online', () => {
    if (!away && !document.hidden && !identityReady) refreshIdentity();
});
window.addEventListener('offline', () => clearTimeout(identityRetry));
// 身份确认后只建一条连接。身份查询慢时，公开首屏仍可先行显示。
refreshIdentity();
if (!navigator.onLine) syncCatalog();
else setTimeout(() => { if (!catalogStream && !document.hidden && !away) syncCatalog(); },120);
