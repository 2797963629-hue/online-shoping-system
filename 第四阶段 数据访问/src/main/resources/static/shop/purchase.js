export const $ = id => document.getElementById(id);

export function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
}

let activeUser;
export async function api(path, method='GET', data) {
    const headers = data ? {'Content-Type':'application/json'} : {};
    if (activeUser && path.startsWith('me/')) headers['X-Expected-User'] = String(activeUser);
    const response = await fetch(path.startsWith('/') ? path : '/api/' + path, {
        method, cache:'no-store',
        headers,
        body:data ? JSON.stringify(data) : undefined
    });
    if (response.ok) return [201,204].includes(response.status) ? null : response.json();
    const problem = await response.json().catch(() => ({}));
    if (response.status === 401) $('sign-in').hidden = false;
    const message = response.status === 401 ? '请先登录顾客账户。' :
        response.status === 403 ? '账户已切换或无权操作，请重新登录。' : problem.detail;
    throw Object.assign(new Error(message || '操作未完成，请刷新页面。'), {status:response.status});
}

export function feedback(error) {
    $('message').textContent = error instanceof TypeError ? '连接失败，请刷新重试。' : error.message;
}

export async function customer(next) {
    $('sign-in').href = '/profile.html?' + next;
    const account = await api('me');
    if (account.roleCode !== 'customer') throw new Error('请使用顾客账户。');
    $('message').textContent = '';
    activeUser = account.userId;
    return activeUser;
}

export function photo(item) {
    const box = el('div', null, 'photo');
    if (item.hasImage) {
        const img = el('img');
        img.alt = '';
        img.src = '/products/' + item.productId + '/image?v=' + item.editVersion;
        box.append(img);
    } else {
        box.dataset.product = item.productId;
        const cell = item.productId >= 1001 && item.productId <= 1008 ? item.productId - 1001 : 8;
        box.style.setProperty('--x', (cell % 3) * 50 + '%');
        box.style.setProperty('--y', Math.floor(cell / 3) * 50 + '%');
    }
    return box;
}

export const cents = item => BigInt(Math.round(item.unitPrice * 100)) * BigInt(item.quantity);
export const sum = items => items.reduce((total,p) => total + cents(p), 0n);
export const money = value => '¥' + (value / 100n).toLocaleString('zh-CN') + '.' + String(value % 100n).padStart(2,'0');
export const unit = item => money(cents({...item, quantity:1}));

export function groupByShop(items) {
    const shops = new Map();
    for (const item of items) {
        if (!shops.has(item.shopId)) shops.set(item.shopId, []);
        shops.get(item.shopId).push(item);
    }
    return shops;
}

// 返回页面时重新校验会话及待确认请求，避免沿用前一账号的缓存。
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
