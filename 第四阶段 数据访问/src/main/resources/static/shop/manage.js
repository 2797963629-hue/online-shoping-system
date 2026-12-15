const $ = id => document.getElementById(id);
const editor = $('product');
let editing = null;
let categories = [];
let busy = false;

async function request(path, method = 'GET', data) {
    const response = await fetch('/api/merchant/' + path, {method, cache:'no-store',
        headers:data ? {'Content-Type':'application/json'} : {}, body:data ? JSON.stringify(data) : undefined});
    if (response.ok) return method === 'GET' ? response.json() : null;
    if ([401,403].includes(response.status)) {
        $('manage').hidden = true;
        $('login').hidden = false;
        throw new Error(response.status === 401 ? '请先登录商家账户。' : '请先在个人信息中申请开店。');
    }
    const error = await response.json().catch(() => ({}));
    throw new Error(error.detail || '操作失败，请检查数据库连接及写入权限。');
}

function edit(item) {
    editing = item?.productId ?? null;
    $('editor').open = Boolean(item);
    editor.reset();
    $('editor-title').textContent = item ? '编辑商品' : '新增商品';
    $('cancel').hidden = !item;
    if (!item) return;
    editor.elements.productName.value = item.productName;
    editor.elements.categoryId.value = item.categoryId;
    editor.elements.unitPrice.value = item.unitPrice;
    editor.elements.productName.focus();
}
$('cancel').onclick = () => edit(null);

async function load() {
    const data = await request('catalog');
    $('store-name').textContent = data.shop.shopName + (data.shop.enabled ? '' : '（已暂停营业）');
    categories = data.categories;
    const selected = editor.elements.categoryId.value;
    editor.elements.categoryId.replaceChildren(...categories.map(c => new Option(c.categoryName, c.categoryId)));
    if (categories.some(c => String(c.categoryId) === selected)) editor.elements.categoryId.value = selected;
    $('items').replaceChildren(...data.products.map(row));
    $('manage').hidden = false;
    $('login').hidden = true;
}

async function change(button, path, method, data, message, onSuccess) {
    if (busy) return;
    busy = button.disabled = true;
    try {
        await request(path, method, data);
        onSuccess?.();
        $('message').textContent = message;
        await load();
    } catch (error) { $('message').textContent = error.message; }
    finally { button.disabled = busy = false; }
}

function row(item) {
    const node = $('item').content.firstElementChild.cloneNode(true);
    node.querySelector('h3').textContent = item.productName;
    const name = categories.find(c => c.categoryId === item.categoryId)?.categoryName ?? '';
    node.querySelector('.metadata').textContent = name + '　¥' + Number(item.unitPrice).toFixed(2) +
        '　库存 ' + item.stockQty + ' 件　' + (item.blocked ? '平台已下架' : item.isActive ? '已上架' : '已下架');
    const path = 'products/' + item.productId;
    node.querySelector('.edit').onclick = () => edit(item);
    const toggle = node.querySelector('.visibility');
    toggle.disabled = Boolean(item.blocked);
    toggle.textContent = item.isActive ? '下架' : '上架';
    toggle.onclick = () => change(toggle, path + '/visibility', 'PUT', {active:!item.isActive}, '商品状态已更新。');
    const stock = node.querySelector('.adjust');
    stock.onsubmit = event => {
        event.preventDefault();
        change(stock.querySelector('button'), path + '/stock', 'POST', {delta:stock.elements.delta.value}, '库存已调整。');
    };
    return node;
}

editor.onsubmit = event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(editor));
    data.categoryId = Number(data.categoryId);
    change(editor.querySelector('button'), editing ? 'products/' + editing : 'products', editing ? 'PUT' : 'POST',
        data, editing ? '已保存商品资料。' : '已新增商品，可调整库存后上架。', () => edit(null));
};
let refundGeneration = 0;
async function loadRefunds() {
    const generation = ++refundGeneration;
    const list = $('refund-list');
    try {
        const rows = await request('refunds');
        if (generation !== refundGeneration) return;
        list.replaceChildren(...rows.map(refundRow));
        $('refund-message').textContent = rows.length ? '' : '暂无退款申请。';
    } catch (error) {
        if (generation !== refundGeneration) return;
        list.replaceChildren();
        $('refund-message').textContent = error.message;
    }
}

function refundRow(refund) {
    const node = $('refund-row').content.firstElementChild.cloneNode(true);
    node.querySelector('h3').textContent = '订单 ' + refund.orderId + ' · ' + refund.productName;
    node.querySelector('.refund-order').textContent = refund.loginName + ' · ' + refund.quantity + ' 件 · 退款金额 ¥' +
        Number(refund.refundAmount).toFixed(2) + ' · ' + refund.requestedAt.replace('T', ' ').slice(0, 19);
    node.querySelector('.refund-reason').textContent = '申请原因：' + refund.reason;
    const status = {PENDING:'待审核', APPROVED:'已退款', REJECTED:'已拒绝'};
    node.querySelector('.refund-status').textContent = status[refund.status] +
        (refund.rejectionReason ? ' · ' + refund.rejectionReason : '');
    const form = node.querySelector('form');
    form.hidden = refund.status !== 'PENDING';
    form.onsubmit = async event => {
        event.preventDefault();
        const decision = event.submitter?.value;
        if (!decision || form.dataset.saving) return;
        const reason = form.querySelector('textarea');
        if (decision === 'REJECTED' && !reason.value.trim()) {
            reason.setCustomValidity('请填写拒绝原因。');
            reason.reportValidity();
            reason.setCustomValidity('');
            return;
        }
        form.dataset.saving = '1';
        const buttons = form.querySelectorAll('button');
        buttons.forEach(button => button.disabled = true);
        try {
            await request('refunds/' + refund.orderId, 'PUT', {decision, rejectionReason:reason.value.trim()});
            await loadRefunds();
            await load();
        } catch (error) {
            $('refund-message').textContent = error instanceof TypeError ? '未收到审核结果，请刷新申请查看。' : error.message;
        } finally {
            delete form.dataset.saving;
            buttons.forEach(button => button.disabled = false);
        }
    };
    return node;
}

$('refresh-refunds').onclick = loadRefunds;
window.addEventListener('pageshow', async () => {
    $('manage').hidden = true;
    try {
        await load();
        $('message').textContent = '';
        showTab();
    }
    catch (error) { $('message').textContent = error.message; }
});

let orderGeneration = 0;
async function loadSales() {
    const generation = ++orderGeneration;
    const list = $('sale-list');
    const id = $('sales-filter').elements.orderId.value;
    try {
        const sales = await request('orders' + (id ? '?orderId=' + encodeURIComponent(id) : ''));
        if (generation !== orderGeneration) return;
        list.replaceChildren();
        if (!sales.length) list.textContent = '没有找到本店订单。';
        for (const sale of sales) {
            const row = document.createElement('article');
            row.className = 'order-row';
            const meta = document.createElement('div');
            meta.className = 'order-meta';
            const time = document.createElement('time');
            time.textContent = sale.createdAt.replace('T', ' ').slice(0, 19);
            meta.append('订单号 ' + sale.orderId + ' · ' + sale.loginName, time);
            const item = document.createElement('div');
            const state = {PENDING:'退款待审核', APPROVED:'已退款', REJECTED:'退款已拒绝'};
            item.textContent = sale.productName + ' × ' + sale.quantity + ' · ' + (state[sale.refundStatus] || '已成交');
            const total = document.createElement('strong');
            total.className = 'price';
            total.textContent = '¥' + Number(sale.orderAmount).toFixed(2);
            row.append(meta, item, total);
            list.append(row);
        }
    } catch (error) { list.textContent = error.message; }
}
$('sales-filter').onsubmit = event => { event.preventDefault(); loadSales(); };
$('sales-filter').onreset = () => setTimeout(loadSales, 0);

function showTab() {
    $('message').textContent = '';
    const tab = ['#sales', '#refunds'].includes(location.hash) ? location.hash : '#products';
    for (const section of document.querySelectorAll('[data-tab]')) section.hidden = '#' + section.id !== tab;
    for (const link of document.querySelectorAll('.work-tabs a')) link.setAttribute('aria-current', link.hash === tab ? 'page' : 'false');
    if (tab === '#sales') loadSales();
    if (tab === '#refunds') loadRefunds();
}
window.addEventListener('hashchange', showTab);
