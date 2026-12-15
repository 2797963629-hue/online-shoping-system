const $ = id => document.getElementById(id);
const editor = $('product');
const category = $('category');
let editing = null;
let categories = [];
let busy = false;

async function request(path, method = 'GET', data) {
    const response = await fetch('/api/admin/' + path, {method, cache:'no-store',
        headers:data ? {'Content-Type':'application/json'} : {}, body:data ? JSON.stringify(data) : undefined});
    if (response.ok) return method === 'GET' ? response.json() : null;
    if ([401,403].includes(response.status)) {
        $('manage').hidden = true;
        $('login').hidden = false;
        throw new Error(response.status === 401 ? '请先登录管理员账户。' : '当前账户没有商品管理权限。');
    }
    const error = await response.json().catch(() => ({}));
    throw new Error(error.detail || '操作失败，请检查数据库连接及写入权限。');
}

function edit(item) {
    editing = item?.productId ?? null;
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
        '　库存 ' + item.stockQty + ' 件　' + (item.isActive ? '在售' : '已下架');
    const path = 'products/' + item.productId;
    node.querySelector('.edit').onclick = () => edit(item);
    const toggle = node.querySelector('.visibility');
    toggle.textContent = item.isActive ? '下架' : '上架';
    toggle.onclick = () => change(toggle, path + '/visibility', 'PUT', {active:!item.isActive}, '商品状态已更新。');
    const stock = node.querySelector('.adjust');
    stock.onsubmit = event => {
        event.preventDefault();
        change(stock.querySelector('button'), path + '/stock', 'POST', {delta:stock.elements.delta.value}, '库存已调整。');
    };
    return node;
}

category.onsubmit = event => {
    event.preventDefault();
    change(category.querySelector('button'), 'categories', 'POST', {name:category.elements.namedItem('name').value},
        '已添加分类。', () => category.reset());
};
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
        await loadRefunds();
        if (location.hash === '#refunds') $('refunds').scrollIntoView();
    }
    catch (error) { $('message').textContent = error.message; }
});
