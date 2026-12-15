const $ = id => document.getElementById(id);
const editor = $('product');
let editing = null;
let store;
let imageData;
let imageRead = 0;
let products = [];

function preview(url) {
    $('preview-box').hidden = !url;
    $('preview').hidden = !url;
    if (url) $('preview').src = url;
    else $('preview').removeAttribute('src');
}

$('remove-image').onclick = () => {
    ++imageRead;
    $('picture').value = '';
    imageData = '';
    editor.querySelector('.submit').disabled = false;
    preview(null);
};

$('picture').onchange = () => {
    const file = $('picture').files[0];
    if (!file) return;
    const token = ++imageRead;
    const save = editor.querySelector('.submit');
    save.disabled = true;
    $('edit-error').textContent = '';
    const invalid = () => {
        if (token !== imageRead) return;
        $('edit-error').textContent = '请选择不超过 2 MB 的 JPG 或 PNG 图片，或移除图片。';
        $('preview-box').hidden = false;
        $('preview').hidden = !$('preview').hasAttribute('src');
    };
    if (!['image/jpeg','image/png'].includes(file.type) || file.size > 2097152) return invalid();
    const reader = new FileReader();
    reader.onload = () => {
        if (token !== imageRead) return;
        imageData = reader.result;
        preview(imageData);
        save.disabled = false;
    };
    reader.onerror = invalid;
    reader.readAsDataURL(file);
};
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
    throw Object.assign(new Error(error.detail || '操作失败，请检查数据库连接及写入权限。'), {status:response.status});
}

function edit(item) {
    ++imageRead;
    editing = item;
    imageData = undefined;
    $('edit-error').textContent = '';
    $('reload-product').hidden = true;
    editor.querySelector('.submit').disabled = false;
    preview(item?.hasImage ? imageUrl(item) : null);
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
    const [data, address] = await Promise.all([request('catalog'), request('return-address')]);
    $('address-reminder').hidden = Boolean(address.recipient);
    $('store-name').textContent = data.shop.shopName + (data.shop.enabled ? '' : '（已暂停营业）');
    if (store && store.shopId !== data.shop.shopId) edit(null);
    store = data.shop;
    $('pause-reason').hidden = Boolean(store.enabled);
    $('pause-reason').textContent = store.enabled ? '' :
        '暂停原因：' + (data.pauseReason || '此前未记录原因') + '　暂停期间请继续处理已有订单和售后。';
    products = data.products;
    const filter = $('log-product');
    const previous = filter.value;
    filter.replaceChildren(new Option('全部商品', ''), ...products.map(p =>
        new Option(p.productName + ' · ' + p.productId, p.productId)));
    if (products.some(p => String(p.productId) === previous)) filter.value = previous;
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
    const saving = button.classList.contains('submit');
    const controls = editor.querySelectorAll('input,select,button:not(.submit)');
    if (saving) controls.forEach(control => control.disabled = true);
    try {
        await request(path, method, data);
        onSuccess?.();
        $('message').textContent = message;
        await load();
    } catch (error) {
        const msg = error instanceof TypeError ? '网络异常，请刷新核对操作结果。' : error.message;
        $('message').textContent = msg;
        if (saving) {
            $('edit-error').textContent = msg;
            $('reload-product').hidden = error.status !== 409;
        }
    }
    finally {
        if (saving) controls.forEach(control => control.disabled = false);
        button.disabled = busy = false;
    }
}

function row(item) {
    const node = $('item').content.firstElementChild.cloneNode(true);
    node.querySelector('h3').textContent = item.productName;
    const name = categories.find(c => c.categoryId === item.categoryId)?.categoryName ?? '';
    node.querySelector('.metadata').textContent = name + '　¥' + Number(item.unitPrice).toFixed(2) +
        '　库存 ' + item.stockQty + ' 件　' + productStatusLabels[item.status];
    const note = node.querySelector('.moderation-note');
    note.hidden = !item.blocked;
    note.textContent = item.blocked ? '平台下架原因：' + (item.blockReason || '此前未记录原因') : '';
    const path = 'products/' + item.productId;
    if (item.hasImage) {
        const img = node.querySelector('img');
        img.src = imageUrl(item);
        img.hidden = false;
    }
    node.querySelector('.edit').onclick = () => { if (!busy) edit(item); };
    const toggle = node.querySelector('.visibility');
    toggle.disabled = Boolean(item.blocked);
    toggle.textContent = item.isActive ? '下架' : '上架';
    toggle.onclick = () => change(toggle, path + '/visibility', 'PUT', {active:!item.isActive}, '商品状态已更新。');
    const stock = node.querySelector('.adjust');
    bindStock(stock, path);
    return node;
}

editor.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const data = Object.fromEntries(new FormData(editor));
    data.categoryId = Number(data.categoryId);
    if (editor.querySelector('.submit').disabled) return;
    data.editVersion = editing?.editVersion;
    data.imageData = imageData;
    change(editor.querySelector('.submit'), editing ? 'products/' + editing.productId : 'products', editing ? 'PUT' : 'POST',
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
    const status = {PENDING:'待审核', APPROVED:'已退款', REJECTED:'已拒绝', WITHDRAWN:'顾客已撤销'};
    node.querySelector('.refund-status').textContent = status[refund.status] +
        (refund.rejectionReason ? ' · ' + refund.rejectionReason : '');
    if (refund.disputeStatus) {
        const outcomes = {PENDING:'待平台裁定', APPROVED:'平台已裁定整单退款', REJECTED:'平台维持商家决定'};
        node.querySelector('.refund-status').append(' · ' + outcomes[refund.disputeStatus] +
            (refund.decisionNote ? ' · ' + refund.decisionNote : ''));
    }
    const details = document.createElement('a');
    details.href = '#sales';
    details.textContent = '查看本店订单明细';
    details.onclick = () => { $('sales-filter').elements.orderId.value = refund.orderId; };
    node.querySelector('.refund-order').append('　', details);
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
            await request('refunds/' + refund.orderId, 'PUT', {decision, refundId:refund.refundId, rejectionReason:reason.value.trim()});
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
    list.textContent = '正在查询订单…';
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
            for (const line of sale.items) {
                const detail = document.createElement('p');
                detail.textContent = line.productName + ' × ' + line.quantity + ' · ¥' + Number(line.salePrice).toFixed(2);
                item.append(detail);
            }
            item.append(orderFlow.labels[sale.orderStatus]);
            if (sale.returnRequest) {
                const link = document.createElement('a');
                link.href = '#returns';
                link.textContent = afterSale.labels[sale.returnRequest.status];
                item.append(' · ', link);
            } else if (sale.refundStatus && sale.refundStatus !== 'APPROVED') item.append(' · ' + state[sale.refundStatus]);
            if (sale.recipient) {
                const address = document.createElement('p');
                address.textContent = [sale.recipient, sale.phone, sale.location].join('　');
                item.append(address);
            }
            const total = document.createElement('strong');
            total.className = 'price';
            total.textContent = '¥' + Number(sale.orderAmount).toFixed(2);
            row.append(meta, item, total, orderFlow.details(sale, true, loadSales));
            if (sale.dispute) item.append(afterSale.dispute(sale,'merchant',loadSales));
            list.append(row);
        }
    } catch (error) {
        if (generation === orderGeneration) list.textContent = error.message;
    }
}
$('sales-filter').onsubmit = event => { event.preventDefault(); loadSales(); };
$('sales-filter').onreset = () => setTimeout(loadSales, 0);

let afterGeneration = 0;
async function loadAfterSale(tab) {
    const current = ++afterGeneration;
    const holder = $(tab === 'returns' ? 'return-list' : 'stat-list');
    holder.textContent = '正在读取…';
    try {
        const [rows, address] = await Promise.all([request(tab),tab === 'returns' ? request('return-address') : null]);
        if (current !== afterGeneration) return;
        if (tab === 'statistics') afterSale.statistics(holder,rows,false);
        else afterSale.queue(holder,rows,false,async () => {
            await loadAfterSale('returns');
            try { await load(); } catch (error) { $('message').textContent = error.message; }
        },address);
    } catch (error) {
        if (current === afterGeneration) holder.textContent = error.message;
    }
}
$('refresh-returns').onclick = () => loadAfterSale('returns');
$('refresh-statistics').onclick = () => loadAfterSale('statistics');

const settings = $('return-settings');
let settingsGeneration = 0;

async function readSettings() {
    const current = ++settingsGeneration;
    settings.reset();
    settings.inert = true;
    settings.querySelector('button').disabled = true;
    $('settings-feedback').textContent = '正在读取…';
    try {
        const address = await request('return-address');
        if (current !== settingsGeneration) return;
        for (const key of ['recipient','phone','location']) settings.elements.namedItem(key).value = address[key];
        $('settings-feedback').textContent = address.recipient ? '' : '还没有设置退货地址。';
        settings.inert = false;
        settings.querySelector('button').disabled = false;
    } catch (error) {
        if (current === settingsGeneration) $('settings-feedback').textContent = error.message;
    }
}

settings.onsubmit = async event => {
    event.preventDefault();
    const button = settings.querySelector('button');
    if (button.disabled) return;
    const data = Object.fromEntries(new FormData(settings));
    if (!confirm('确认保存？等待本店提供地址的退货单会自动收到此收件信息。')) return;
    const current = ++settingsGeneration;
    button.disabled = true;
    try {
        await request('return-address','PUT',data);
        $('address-reminder').hidden = true;
        if (current === settingsGeneration) $('settings-feedback').textContent = '已保存默认退货地址。';
    } catch (error) {
        if (current === settingsGeneration) $('settings-feedback').textContent = error.message;
    } finally {
        if (current === settingsGeneration) button.disabled = false;
    }
};

function showTab() {
    $('message').textContent = '';
    const tab = ['#sales', '#refunds', '#inventory', '#returns', '#statistics', '#settings'].includes(location.hash) ? location.hash : '#products';
    for (const section of document.querySelectorAll('[data-tab]')) section.hidden = '#' + section.id !== tab;
    for (const link of document.querySelectorAll('.work-tabs a')) link.setAttribute('aria-current', link.hash === tab ? 'page' : 'false');
    if (tab === '#settings') readSettings();
    if (tab === '#inventory') loadLogs();
    if (tab === '#sales') loadSales();
    if (tab === '#refunds') loadRefunds();
    if (tab === '#returns' || tab === '#statistics') loadAfterSale(tab.slice(1));
}
window.addEventListener('hashchange', showTab);

function imageUrl(item) {
    return '/api/merchant/products/' + item.productId + '/image?v=' + item.editVersion;
}

$('reload-product').onclick = async () => {
    const old = editing;
    try {
        await load();
        if (editing !== old) return;
        edit(products.find(p => p.productId === old.productId));
        $('message').textContent = '已读取最新商品资料，请核对价格后重新编辑。';
    } catch (error) { $('edit-error').textContent = error.message; }
};

function bindStock(form, path) {
    const key = 'stock:' + store.ownerId + ':' + store.shopId + ':' + path;
    const button = form.querySelector('button');
    const result = form.querySelector('small');
    const {delta, reason} = form.elements;
    function render(pending) {
        delta.readOnly = reason.readOnly = Boolean(pending);
        button.textContent = pending ? '重试原调整' : '调整';
        if (pending) {
            delta.value = pending.delta;
            reason.value = pending.reason;
            result.textContent = '未收到确认。重试会沿用原请求号，已入账的调整不会重复执行。';
        }
    }
    try { render(JSON.parse(sessionStorage.getItem(key))); }
    catch {
        button.disabled = true;
        result.textContent = '浏览器无法保存请求号，请允许网站存储后刷新。';
    }
    form.onsubmit = async event => {
        event.preventDefault();
        if (busy) return;
        if (Number(delta.value) === 0) {
            result.textContent = '调整量不能为 0。';
            return;
        }
        busy = button.disabled = true;
        let payload;
        try {
            payload = JSON.parse(sessionStorage.getItem(key)) || {
                delta:delta.value, reason:reason.value.trim(), requestId:crypto.randomUUID()
            };
            sessionStorage.setItem(key, JSON.stringify(payload));
            render(payload);
            result.textContent = '正在提交…';
            await request(path + '/stock', 'POST', payload);
            sessionStorage.removeItem(key);
            render(null);
            form.reset();
            result.textContent = $('message').textContent = '库存已确认，可在库存流水中查看。';
            try { await load(); }
            catch { result.textContent = '调整已确认，最新库存读取失败，请刷新。'; }
        } catch (error) {
            if (error.status === 400 || error.status === 404 || error.status === 409) {
                sessionStorage.removeItem(key);
                render(null);
                result.textContent = error.message;
            } else if (payload && delta.readOnly) render(payload);
            else result.textContent = '无法保存请求号，未发送调整。请使用 localhost 并允许网站存储。';
        } finally { busy = button.disabled = false; }
    };
}

let logGeneration = 0;
async function loadLogs(before) {
    const generation = ++logGeneration;
    const list = $('log-list');
    const more = $('log-more');
    const params = new URLSearchParams();
    if ($('log-product').value) params.set('productId', $('log-product').value);
    if (before) params.set('before', before);
    else list.replaceChildren();
    more.hidden = true;
    $('log-status').textContent = '正在读取…';
    try {
        const rows = await request('stock-logs?' + params);
        if (generation !== logGeneration) return;
        const sources = {OPENING:'期初', MANUAL:'手动调整', SALE:'历史销售', REFUND:'退款回补', RESERVE:'下单预占', RELEASE:'释放预占'};
        for (const row of rows) {
            const article = document.createElement('article');
            const title = document.createElement('h3');
            title.textContent = row.productName + ' · ' + sources[row.changeType];
            const amount = document.createElement('strong');
            amount.textContent = (row.delta > 0 ? '+' : '') + row.delta + ' 件';
            const info = document.createElement('p');
            info.append(amount, '　库存 ' + row.beforeQty + ' → ' + row.afterQty + '　' + row.reason);
            const meta = document.createElement('small');
            meta.textContent = row.createdAt.replace('T', ' ').slice(0, 19) + ' · ' + (row.loginName || '系统') +
                (row.orderId ? ' · 订单 ' + row.orderId : row.requestId ? ' · 请求号 ' + row.requestId : '');
            article.append(title, info, meta);
            list.append(article);
        }
        $('log-status').textContent = list.children.length ? '' : '暂无库存流水。';
        more.hidden = rows.length < 50;
        more.onclick = () => loadLogs(rows.at(-1).logId);
    } catch (error) {
        if (generation !== logGeneration) return;
        $('log-status').textContent = '流水读取失败，请重试。';
        more.hidden = !before;
    }
}
$('log-product').onchange = $('log-refresh').onclick = () => loadLogs();
