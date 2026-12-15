const byId = id => document.getElementById(id);
const results = byId('results');
const summary = byId('summary');
const search = byId('keyword');
const dialog = byId('dialog');
const formatPrice = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY'});
const state = new URLSearchParams(location.search);
let categoryId = state.get('categoryId') || '';
let keyword = state.get('keyword')?.trim() || '';
let currentRows = [];
let activeRequest;
let detailRequest;
search.value = keyword;
byId('in-stock').checked = state.get('inStock') === '1';

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}
async function read(path, signal) {
    const response = await fetch(path, {signal, cache:'no-store'});
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
}
function photo(node, product) {
    const id = product.productId;
    if (product.hasImage) {
        const img = document.createElement('img');
        img.src = '/products/' + id + '/image?v=' + product.editVersion;
        img.alt = product.productName;
        img.loading = 'lazy';
        node.append(img);
        return;
    }
    node.dataset.product = String(id);
    const cell = id >= 1001 && id <= 1008 ? id - 1001 : 8;
    node.style.setProperty('--x', (cell % 3) * 50 + '%');
    node.style.setProperty('--y', Math.floor(cell / 3) * 50 + '%');
}
function setStock(node, qty) {
    node.textContent = qty === 0 ? '暂时缺货' : qty === 1 ? '仅剩 1 件' : '库存 ' + qty + ' 件';
    node.className = 'stock' + (qty === 0 ? ' sold' : qty === 1 ? ' low' : '');
}
function saveFilters() {
    const url = new URL(location.href);
    url.search = '';
    if (keyword) url.searchParams.set('keyword', keyword);
    if (categoryId) url.searchParams.set('categoryId', categoryId);
    if (byId('in-stock').checked) url.searchParams.set('inStock', '1');
    history.replaceState(null, '', url);
}
function empty(message, label, action) {
    const box = element('div', undefined, 'notice');
    const button = element('button', label, 'action');
    button.onclick = action;
    box.append(element('p', message), button);
    results.replaceChildren(box);
}
function draw() {
    const rows = currentRows.filter(p => !byId('in-stock').checked || p.stockQty > 0);
    summary.textContent = '找到 ' + rows.length + ' 件商品';
    results.replaceChildren();
    if (!rows.length) {
        empty('没有找到符合条件的商品', '查看全部商品', () => {
            keyword = categoryId = search.value = '';
            byId('in-stock').checked = false;
            load();
        });
        return;
    }
    for (const p of rows) {
        const row = byId('row').content.firstElementChild.cloneNode(true);
        photo(row.querySelector('.photo'), p);
        row.querySelector('.category').textContent = p.shopName + ' · ' + p.categoryName;
        row.querySelector('h2').textContent = p.productName;
        row.querySelector('.price').textContent = formatPrice.format(p.unitPrice);
        setStock(row.querySelector('.stock'), p.stockQty);
        const button = row.querySelector('.detail');
        button.setAttribute('aria-label', '查看' + p.productName + '详情');
        button.onclick = () => openDetail(p.productId);
        results.append(row);
    }
}
function drawTabs(catalog) {
    const categories = new Map([['', '全部商品']]);
    for (const p of catalog) categories.set(String(p.categoryId), p.categoryName);
    const nav = byId('categories');
    nav.replaceChildren();
    for (const [id, name] of categories) {
        const b = element('button', name, 'tab');
        b.type = 'button';
        b.setAttribute('aria-pressed', String(id === categoryId));
        b.onclick = () => { categoryId = id; keyword = search.value.trim(); load(); };
        nav.append(b);
    }
}
async function load() {
    activeRequest?.abort();
    const request = new AbortController();
    activeRequest = request;
    saveFilters();
    summary.textContent = '正在读取商品…';
    results.replaceChildren();
    const query = new URLSearchParams();
    if (keyword) query.set('keyword', keyword);
    if (categoryId) query.set('categoryId', categoryId);
    try {
        const all = read('/products', request.signal);
        const [catalog, matches] = await Promise.all([all, query.size ? read('/products?' + query, request.signal) : all]);
        if (request.signal.aborted) return;
        currentRows = matches;
        drawTabs(catalog);
        draw();
    } catch (error) {
        if (request.signal.aborted) return;
        currentRows = [];
        summary.textContent = '商品读取失败';
        empty('暂时无法读取商品，请检查数据库连接。', '重新加载', load);
    }
}
async function openDetail(id) {
    detailRequest?.abort();
    const request = new AbortController();
    detailRequest = request;
    const body = byId('detail-body');
    const title = element('h2', '正在读取…');
    title.id = 'detail-title';
    body.replaceChildren(title);
    dialog.showModal();
    try {
        const p = await read('/products/' + id, request.signal);
        if (request.signal.aborted) return;
        const thumb = element('div', undefined, 'photo');
        photo(thumb, p);
        title.textContent = p.productName;
        const numbers = element('div', undefined, 'numbers');
        const stock = element('span');
        setStock(stock, p.stockQty);
        numbers.append(element('strong', formatPrice.format(p.unitPrice), 'price'), stock);
        body.replaceChildren(thumb, element('small', p.shopName + ' · ' + p.categoryName, 'category'), title, numbers);
        if (p.stockQty > 0) {
            const buy = element('a', '前往购买', 'submit');
            buy.href = '/checkout.html?productId=' + id;
            const add = element('button', '加入购物车', 'action');
            const cart = element('a', '查看购物车', 'cart-link');
            cart.href = '/cart.html';
            const status = element('p');
            status.setAttribute('role', 'status');
            add.onclick = async () => {
                add.disabled = true;
                try {
                    const response = await fetch('/api/me/cart/' + id, {method:'POST',
                        headers:{'Content-Type':'application/json'}, body:JSON.stringify({quantity:1})});
                    if (response.status === 401) {
                        location.href = '/profile.html?add=' + id;
                        return;
                    }
                    if (!response.ok) {
                        const problem = await response.json().catch(() => ({}));
                        status.textContent = problem.detail || '请使用顾客账号加入购物车。';
                        return;
                    }
                    status.textContent = '已加入购物车 1 件。';
                } catch { status.textContent = '未收到结果，请先查看购物车。'; }
                finally { add.disabled = false; }
            };
            const actions = element('div', undefined, 'buy-actions');
            actions.append(buy, add, cart);
            body.append(actions, status);
        }
    } catch (error) {
        if (!request.signal.aborted) title.textContent = error.message === '404' ? '此商品已下架或不存在' : '商品详情读取失败';
    }
}
dialog.addEventListener('close', () => detailRequest?.abort());
byId('close').onclick = () => dialog.close();
dialog.addEventListener('click', event => { if (event.target === dialog && !event.target.matches(':hover')) dialog.close(); });
byId('search').onsubmit = event => {
    event.preventDefault();
    keyword = search.value.trim();
    load();
};
const resume = state.get('detail');
if (/^\d+$/.test(resume || '')) openDetail(Number(resume));
byId('in-stock').onchange = () => { saveFilters(); load(); };

load();
