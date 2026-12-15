const $ = id => document.getElementById(id);
const tabs = Array.from(document.querySelectorAll('[data-tab]'));

function showTab() {
    const active = tabs.find(tab => '#' + tab.id === location.hash) || tabs[0];
    for (const tab of tabs) tab.hidden = tab !== active;
    for (const link of document.querySelectorAll('.work-tabs a')) {
        link.setAttribute('aria-current', link.hash === '#' + active.id ? 'page' : 'false');
    }
}

async function request(path, method = 'GET', data) {
    const response = await fetch('/api/admin/' + path, {
        method, cache:'no-store', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
    });
    if ([401,403].includes(response.status)) {
        $('platform').hidden = true;
        $('login').hidden = false;
        throw new Error('请使用平台管理员账号登录。');
    }
    if (!response.ok) {
        const problem = await response.json().catch(() => ({}));
        throw new Error(problem.detail || '操作失败，请刷新后重试。');
    }
    if (method === 'GET') return response.json();
}

function row(title, description) {
    const article = document.createElement('article');
    article.className = 'refund-review';
    const heading = document.createElement('h3');
    heading.textContent = title;
    const text = document.createElement('p');
    text.textContent = description;
    article.append(heading, text);
    return article;
}

function action(label, onClick) {
    const button = document.createElement('button');
    button.className = 'action';
    button.textContent = label;
    button.type = 'button';
    button.onclick = onClick;
    return button;
}

function applicationRow(a) {
    const status = {PENDING:'待审核', APPROVED:'已通过', REJECTED:'已拒绝'};
    const item = row(a.shopName + ' · ' + status[a.status],
        a.loginName + ' · ' + a.requestedAt.replace('T',' ').slice(0,19) + ' · ' + a.introduction);
    if (a.status !== 'PENDING') {
        if (a.rejectionReason) item.append('拒绝原因：' + a.rejectionReason);
        return item;
    }
    const path = 'applications/' + a.applicationId;
    const box = document.createElement('div');
    box.className = 'refund-form';
    const label = document.createElement('label');
    label.textContent = '拒绝原因（拒绝时必填）';
    const reason = document.createElement('textarea');
    reason.maxLength = 200;
    label.append(reason);
    const approve = action('同意开店', () => change(path, 'PUT', {decision:'APPROVED'}));
    const reject = action('拒绝申请', () => {
        if (!reason.value.trim()) {
            reason.setCustomValidity('请填写拒绝原因。');
            reason.reportValidity();
            reason.setCustomValidity('');
            return;
        }
        change(path, 'PUT', {decision:'REJECTED', rejectionReason:reason.value.trim()});
    });
    const actions = document.createElement('div');
    actions.append(approve, ' ', reject);
    box.append(label, actions);
    item.append(box);
    return item;
}

async function load() {
    const data = await request('platform');
    $('applications').replaceChildren(...data.applications.map(applicationRow));
    if (!data.applications.length) $('applications').textContent = '暂无入驻申请。';
    $('shops').replaceChildren(...data.shops.map(shop => {
        const item = row(shop.shopName + (shop.enabled ? ' · 营业中' : ' · 已暂停'), shop.loginName + ' · ' + shop.introduction);
        item.append(action(shop.enabled ? '暂停营业' : '恢复营业', () =>
            change('shops/' + shop.shopId, 'PUT', {enabled:!shop.enabled})));
        return item;
    }));
    $('products').replaceChildren(...data.products.map(product => {
        const item = row(product.productName, product.shopName + ' · 商品编号 ' + product.productId);
        item.append(action(product.blocked ? '解除限制' : '平台下架', () =>
            change('products/' + product.productId + '/moderation', 'PUT', {blocked:!product.blocked})));
        return item;
    }));
    $('category-list').textContent = data.categories.map(c => c.categoryName).join('　');
    $('platform').hidden = false;
    $('login').hidden = true;
    showTab();
}

let busy = false;
async function change(path, method, data) {
    if (busy) return;
    busy = true;
    $('platform').inert = true;
    $('refresh').disabled = true;
    try {
        if (path) await request(path, method, data);
        if (path === 'categories') $('category').reset();
        await load();
        $('message').textContent = path ? '操作已完成。' : '';
    } catch (error) {
        $('message').textContent = error instanceof TypeError ? '连接中断，请刷新查看最新状态。' : error.message;
    } finally {
        $('platform').inert = false;
        $('refresh').disabled = busy = false;
    }
}
$('category').onsubmit = event => {
    event.preventDefault();
    change('categories', 'POST', {name:$('category').elements.namedItem('name').value});
};
$('refresh').onclick = () => change();
window.addEventListener('hashchange', showTab);
window.addEventListener('pageshow', () => change());
window.addEventListener('pagehide', () => { $('platform').hidden = true; });
