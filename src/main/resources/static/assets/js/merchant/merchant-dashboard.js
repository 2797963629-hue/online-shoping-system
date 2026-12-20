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
    $('edit-error').textContent = '';
    editor.querySelector('.submit').disabled = false;
    preview(null);
};

$('picture').onchange = () => {
    const file = $('picture').files[0];
    const token = ++imageRead;
    const save = editor.querySelector('.submit');
    $('edit-error').textContent = '';
    if (!file) {
        // 清空文件选择只取消本次上传，移除原图由专用按钮确认。
        imageData = undefined;
        preview(editing?.hasImage ? imageUrl(editing) : null);
        save.disabled = false;
        return;
    }
    save.disabled = true;
    const invalid = reason => {
        if (token !== imageRead) return;
        $('picture').value = '';
        $('edit-error').textContent = reason + '请重新选择或移除图片。';
        $('preview-box').hidden = false;
        $('preview').hidden = !$('preview').hasAttribute('src');
    };
    const formatError = '仅支持格式与文件内容一致的 JPG 或 PNG 图片。';
    if (!['image/jpeg','image/png'].includes(file.type)) return invalid(formatError);
    if (!file.size) return invalid('图片文件为空。');
    if (file.size > 2 * 1024 * 1024) return invalid('图片大小不能超过 2 MB。');
    const reader = new FileReader();
    reader.onload = () => {
        if (token !== imageRead) return;
        // 浏览器能识别部分误标类型的图片，服务端要求文件签名与声明一致。
        const start = reader.result.indexOf(',') + 1;
        const signature = file.type === 'image/jpeg' ? '\xff\xd8\xff' : '\x89PNG\r\n\x1a\n';
        if (!atob(reader.result.slice(start,start+12)).startsWith(signature)) return invalid(formatError);
        const image = new Image();
        image.onload = () => {
            if (token !== imageRead) return;
            const {naturalWidth:w,naturalHeight:h} = image;
            if (!w || !h) return invalid('图片尺寸无效。');
            if (w > 4096 || h > 4096) return invalid('图片单边不能超过 4096 像素。');
            if (w * h > 12000000) return invalid('图片总像素不能超过 1200 万。');
            imageData = reader.result;
            preview(imageData);
            save.disabled = false;
        };
        image.onerror = () => invalid('图片损坏或无法解码。');
        image.src = reader.result;
    };
    reader.onerror = reader.onabort = () => invalid('图片读取失败。');
    reader.readAsDataURL(file);
};
let categories = [];
let busy = false;

const liveDesk = DeskLive.connect('merchant',$('manage'),() => busy || $('refresh').disabled,() => {
    ++catalogGeneration;
    productPages.leave();
    stockDrafts.clear();
    $('items').replaceChildren();
    edit(null);
});
const request = liveDesk.track(async (path, method = 'GET', data) => {
    const response = await fetch(path === 'identity' ? '/api/me' : '/api/merchant/' + path, {method, cache:'no-store',
        headers:{...liveDesk.headers(),...(data ? {'Content-Type':'application/json'} : {})},
        body:data ? JSON.stringify(data) : undefined}).catch(cause => {
        throw new Error(method === 'GET' ? '连接失败，请重试。' : '未收到操作结果，请刷新核对。',{cause});
    });
    if (response.ok) return method === 'GET' ? response.json() : null;
    if ([401,403].includes(response.status)) {
        liveDesk.deny(response.status);
        throw new Error(response.status === 401 ? '请先登录商家账户。' : '请使用已开店的顾客账号，或前往个人中心申请开店。');
    }
    const error = await response.json().catch(() => ({}));
    throw Object.assign(new Error(error.detail || '操作未完成，请稍后重试。'), {status:response.status});
});

function edit(item,creating=false) {
    ++imageRead;
    editing = item;
    imageData = undefined;
    $('edit-error').textContent = '';
    $('reload-product').hidden = true;
    editor.querySelector('.submit').disabled = false;
    preview(item?.hasImage ? imageUrl(item) : null);
    $('editor').open = Boolean(item) || creating;
    $('editor').hidden = !$('editor').open;
    editor.reset();
    $('editor-title').textContent = item ? '编辑商品' : '新增商品';
    if ($('editor').hidden) return;
    if (item) {
        editor.elements.productName.value = item.productName;
        editor.elements.categoryId.value = item.categoryId;
        editor.elements.unitPrice.value = item.unitPrice;
        editor.elements.description.value = item.description ?? '';
        editor.elements.specifications.value = item.specifications ?? '';
    }
    $('editor').scrollIntoView({block:'start'});
    editor.elements.productName.focus();
}
$('cancel').onclick = () => edit(null);

let catalogGeneration = 0, catalogDirty = false;
// 只有工作台待发货缩略图和库存流水的选品列表依赖完整目录。
const needsFullCatalog = tab => tab === 'overview' || tab === 'inventory';
const catalogPath = tab => needsFullCatalog(tab) ? 'catalog' : 'catalog?includeProducts=false';
async function load() {
    const current = ++catalogGeneration;
    if (!store) {
        const account = await request('identity');
        if (current !== catalogGeneration) return;
        liveDesk.identify(account.userId);
    }
    const tab = route().tab;
    const [data,address] = await Promise.all([request(catalogPath(tab)),request('return-address')]);
    if (current !== catalogGeneration) return;
    $('address-reminder').hidden = Boolean(address.recipient);
    applyCatalog(data,false,needsFullCatalog(tab));
    $('account-menu').hidden = false;
    $('manage').hidden = false;
    $('login').hidden = true;
}

function syncOptions(select, entries, live) {
    return DeskLive.render(select,entries,live,() => {
        const selected = select.value;
        select.replaceChildren(...entries.map(([label,id]) => new Option(label,id)));
        if (entries.some(([,id]) => String(id) === selected)) select.value = selected;
    });
}

function applyCatalog(data,live,full) {
    liveDesk.identify(data.shop.ownerId);
    catalogDirty = !full;
    store = data.shop;
    DeskLive.render($('store-state'),[store,data.pauseReason],live,() => {
        Desk.account(store);
        $('store-state').textContent = store.enabled ? '营业中' : '已暂停营业';
        $('store-state').classList.toggle('paused',!store.enabled);
        $('pause-reason').hidden = Boolean(store.enabled);
        $('pause-reason').textContent = store.enabled ? '' :
            '暂停原因：' + (data.pauseReason || '此前未记录原因') + '　暂停期间请继续处理已有订单和售后。';
    });
    categories = data.categories;
    const choices = syncOptions(editor.elements.categoryId,categories.map(c => [c.categoryName,c.categoryId]),live);
    if (!full) return choices;
    products = data.products;
    const logs = syncOptions($('log-product'),[['全部商品',''],...products.map(p =>
        [p.productName + ' · ' + p.productId,p.productId])],live);
    if (logs === false || choices === false) return false;
}

async function reloadProducts() {
    await load();
    if (route().tab === 'products') await productPages.enter();
}

async function change(button, path, method, data, message, onSuccess) {
    if (busy) return;
    busy = button.disabled = true;
    const saving = button.classList.contains('submit');
    const controls = editor.querySelectorAll('input,select,textarea,button:not(.submit)');
    if (saving) controls.forEach(control => control.disabled = true);
    try {
        await request(path, method, data);
        onSuccess?.();
        $('message').textContent = message;
        await reloadProducts();
    } catch (error) {
        const msg = error instanceof TypeError ? '页面显示异常，请刷新核对操作结果。' : error.message;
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
    node.dataset.productId = item.productId;
    node.querySelector('h3').textContent = item.productName;
    const name = categories.find(c => c.categoryId === item.categoryId)?.categoryName ?? '';
    node.querySelector('.metadata').textContent = '编号 ' + item.productId + (name ? ' · ' + name : '');
    node.querySelector('.unit-price').textContent = Desk.money(item.unitPrice);
    node.querySelector('.stock-qty').textContent = '库存 ' + item.stockQty + ' 件';
    const status = node.querySelector('.product-status');
    status.dataset.status = item.status;
    status.textContent = productStatusLabels[item.status] || '状态未知';
    const note = node.querySelector('.moderation-note');
    note.hidden = !item.blocked;
    note.textContent = item.blocked ? '平台下架原因：' + (item.blockReason || '此前未记录原因') : '';
    const path = 'products/' + item.productId;
    node.querySelector('.item-info').prepend(Gogo.picture(item,imageUrl(item)));
    node.querySelector('.edit').onclick = () => {
        if (busy) return;
        if (!$('editor').hidden && !confirm('放弃当前编辑内容，重新读取商品资料？')) return;
        edit(item);
    };
    const toggle = node.querySelector('.visibility');
    toggle.disabled = Boolean(item.blocked);
    toggle.textContent = item.isActive ? '下架' : '上架';
    toggle.onclick = () => change(toggle, path + '/visibility', 'PUT', {active:!item.isActive}, '商品状态已更新。');
    const stock = node.querySelector('.adjust');
    bindStock(stock, item.productId);
    return node;
}

editor.onsubmit = event => {
    event.preventDefault();
    if (busy) return;
    const data = Object.fromEntries(new FormData(editor));
    data.categoryId = Number(data.categoryId);
    if (editor.querySelector('.submit').disabled) return;
    // 与服务端 codePointCount 一致。对发送的文本统一换行，避免 CRLF 多计一字。
    for (const [field,label,limit] of [['description','商品描述',2000],['specifications','商品规格',500]]) {
        data[field] = data[field].replace(/\r\n?/g,'\n');
        if ([...data[field]].length > limit) {
            $('edit-error').textContent = label + '最多填写 ' + limit + ' 字，请缩短后再保存。';
            editor.elements[field].focus();
            return;
        }
    }
    $('edit-error').textContent = '';
    data.editVersion = editing?.editVersion;
    data.imageData = imageData;
    return change(editor.querySelector('.submit'), editing ? 'products/' + editing.productId : 'products', editing ? 'PUT' : 'POST',
        data, editing ? '已保存商品资料。' : '已新增商品，可调整库存后上架。', () => edit(null));
};
let refundGeneration = 0;
async function loadRefunds() {
    const generation = ++refundGeneration;
    const list = $('refund-list');
    try {
        const rows = await request('refunds');
        if (generation !== refundGeneration) return;
        renderRefunds(rows,false);
    } catch (error) {
        if (generation !== refundGeneration) return;
        list.replaceChildren();
        $('refund-message').textContent = error.message;
    }
}

function renderRefunds(rows,live) {
    if (route().state === 'PENDING') rows = rows.filter(row => row.status === 'PENDING');
    const result = DeskLive.rows($('refund-list'),rows,'refundId',refundRow,null,live);
    const text = rows.length ? '' : '暂无退款申请。';
    if (!live || $('refund-message').textContent === '暂无退款申请。' || !$('refund-message').textContent) {
        if ($('refund-message').textContent !== text) $('refund-message').textContent = text;
    }
    return result;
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
    details.href = '#sales?orderId=' + refund.orderId;
    details.textContent = '查看本店订单明细';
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
        if (decision === 'APPROVED' && !confirm('确认将订单 ' + refund.orderId + ' 整单退款 ' + Desk.money(refund.refundAmount) + ' 并回补库存？')) return;
        form.dataset.saving = '1';
        const buttons = form.querySelectorAll('button');
        buttons.forEach(button => button.disabled = true);
        try {
            await request('refunds/' + refund.orderId, 'PUT', {decision, refundId:refund.refundId, rejectionReason:reason.value.trim()});
            await loadRefunds();
            await load();
        } catch (error) {
            $('refund-message').textContent = error instanceof TypeError ? '页面显示异常，请刷新核对审核结果。' : error.message;
        } finally {
            delete form.dataset.saving;
            buttons.forEach(button => button.disabled = false);
        }
    };
    return node;
}

$('refresh-refunds').onclick = loadRefunds;
let deskGeneration = 0;
async function openDesk() {
    const current = ++deskGeneration;
    $('manage').hidden = true;
    $('account-menu').hidden = true;
    $('message').textContent = '正在读取…';
    try {
        await load();
        if (current !== deskGeneration) return;
        $('message').textContent = '';
        showTab();
    } catch (error) {
        if (current !== deskGeneration) return;
        if (!$('login').hidden) {
            $('message').textContent = error.message;
            return;
        }
        const retry = Gogo.node('button','重试','action');
        retry.onclick = openDesk;
        $('message').replaceChildren('暂时无法读取商家数据。　',retry);
    }
}
window.addEventListener('pageshow',openDesk);

const orderPages = createOrderPages(request,saleRow);
const productPages = createProductPages(request,row);

function saleRow(sale,previous,refresh) {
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
    row.append(meta, item, total, orderFlow.details(sale, true, refresh));
    if (previous?.querySelector('.order-events[open]')) row.querySelector('.order-events').open = true;
    if (sale.dispute) item.append(afterSale.dispute(sale,'merchant',refresh));
    return row;
}


let afterGeneration = 0;
async function loadAfterSale(tab) {
    const current = ++afterGeneration;
    const holder = $(tab === 'returns' ? 'return-list' : 'stat-list');
    DeskLive.forget(holder);
    holder.textContent = '正在读取…';
    try {
        const [rows, address] = await Promise.all([request(tab),tab === 'returns' ? request('return-address') : null]);
        if (current !== afterGeneration) return;
        renderAfterSale(tab,rows,address,false);
    } catch (error) {
        if (current === afterGeneration) holder.textContent = error.message;
    }
}
function renderAfterSale(tab,rows,address,live) {
    if (tab === 'statistics') {
        const holder = $('stat-list');
        return DeskLive.render(holder,rows,live,() => afterSale.statistics(holder,rows,false));
    }
    const visible = route().state === 'RECEIVED' ? rows.filter(r => r.returnRequest?.status === 'RECEIVED') : rows;
    return DeskLive.queue($('return-list'),visible,false,async () => {
        await loadAfterSale('returns');
        try { await load(); } catch (error) { $('message').textContent = error.message; }
    },address,live);
}
$('refresh-returns').onclick = () => loadAfterSale('returns');
$('refresh-statistics').onclick = () => loadAfterSale('statistics');

const settings = $('return-settings');
let settingsGeneration = 0;

async function readSettings() {
    const current = ++settingsGeneration;
    DeskLive.forget(settings);
    settings.reset();
    settings.inert = true;
    settings.querySelector('button').disabled = true;
    $('settings-feedback').textContent = '正在读取…';
    try {
        const address = await request('return-address');
        if (current !== settingsGeneration) return;
        renderSettings(address,false);
    } catch (error) {
        if (current === settingsGeneration) $('settings-feedback').textContent = error.message;
    }
}

function renderSettings(address,live) {
    const keys = ['recipient','phone','location'];
    const values = keys.map(key => address[key] || '');
    return DeskLive.render(settings,values,live,() => {
        keys.forEach((key,index) => {
            const input = settings.elements.namedItem(key);
            input.value = input.defaultValue = values[index];
        });
        $('settings-feedback').textContent = address.recipient ? '' : '还没有设置退货地址。';
        settings.inert = false;
        settings.querySelector('button').disabled = false;
    });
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
        if (current === settingsGeneration) {
            for (const key of Object.keys(data)) settings.elements.namedItem(key).defaultValue = data[key];
            DeskLive.forget(settings);
            $('settings-feedback').textContent = '已保存默认退货地址。';
        }
    } catch (error) {
        if (current === settingsGeneration) $('settings-feedback').textContent = error.message;
    } finally {
        if (current === settingsGeneration) button.disabled = false;
    }
};

// hash 仍兼容旧入口，工作台待办附带筛选或定位到一笔订单。
function route() {
    const [id,query] = location.hash.slice(1).split('?');
    const tab = document.querySelectorAll('[data-tab]');
    const params = new URLSearchParams(query);
    const order = params.get('orderId');
    return {
        tab:[...tab].some(section => section.id === id) ? id : 'overview',
        state:params.get('state'),
        orderId:/^\d{1,18}$/.test(order || '') ? order : '',
        ship:params.get('ship') === '1'
    };
}

function shippingRow(order, catalog) {
    const {node,link,picture} = Gogo;
    const lines = node('div');
    for (const item of order.items) {
        const line = node('div',null,'order-product');
        const desc = node('div');
        const p = catalog.get(item.productId) || item;
        desc.append(node('b',item.productName),node('small','× ' + item.quantity));
        line.append(picture(p,imageUrl(p)),desc);
        lines.append(line);
    }
    const details = '#sales?orderId=' + order.orderId;
    const actions = node('div',null,'quick-actions');
    actions.append(link(details + '&ship=1','去发货',null,'outline-link'),link(details,'详情'));
    return [lines,order.orderId,Desk.stamp(order.createdAt),Desk.money(order.orderAmount),
        node('span','待发货','to-ship'),actions];
}

let overviewGeneration = 0;
async function overview() {
    const current = ++overviewGeneration;
    const holder = $('overview');
    DeskLive.forget(holder);
    holder.replaceChildren(Desk.empty('正在读取经营数据…'));
    try {
        const data = await request('overview');
        if (current !== overviewGeneration) return;
        renderOverview(data,false);
    } catch (error) {
        if (current === overviewGeneration) holder.replaceChildren(Desk.empty(error instanceof TypeError ?
            '无法读取经营数据，请刷新重试。' : error.message));
    }
}

function renderOverview(data,live) {
    const holder = $('overview');
    const images = products.map(p => [p.productId,p.hasImage,p.editVersion]);
    return DeskLive.render(holder,[data,images],live,() => {
        const summary = data.summary;
        if (summary.shopId !== store.shopId) throw new Error('店铺已切换，请刷新后查看。');
        const totals = Desk.panel('经营概况','#statistics','销售统计','累计');
        totals.append(Desk.metrics([
            ['净销售额',Desk.money(summary.netSales),'coins','orange'],
            ['成交订单',summary.paidOrders,'orders','amber'],
            ['销售额',Desk.money(summary.sales),'bag','green'],
            ['退款额',Desk.money(summary.refunds),'undo','red']
        ],'totals'));
        const todos = Desk.metrics([
            ['待发货',data.toShipCount,'box','orange','#sales?state=TO_SHIP'],
            ['待审退款',data.pendingRefundCount,'refunds','gold','#refunds?state=PENDING'],
            ['待验收',data.pendingInspectionCount,'box','blue','#returns?state=RECEIVED'],
            ['缺货商品',data.soldOutCount,'alert','red','#products?state=SOLD_OUT']
        ],'todos');
        const ship = Desk.panel('待发货订单','#sales','全部订单');
        ship.classList.add('shipping');
        const catalog = new Map(products.map(product => [product.productId,product]));
        const rows = data.toShipOrders.map(order => shippingRow(order,catalog));
        ship.append(rows.length ? Desk.table(['商品信息','订单号','下单时间','订单金额','状态','操作'],rows) :
            Desk.empty('暂无待发货订单。'));
        holder.replaceChildren(totals,todos,ship);
    });
}

async function showTab() {
    liveDesk.invalidate();
    if ($('manage').hidden) return;
    startLive();
    const current = route();
    const {tab,state} = current;
    ++overviewGeneration;
    $('message').textContent = '';
    Desk.activate(tab);
    if (tab === 'messages') liveDesk.openMessages();
    else liveDesk.leaveMessages();
    $('new-product').hidden = tab !== 'products';
    document.querySelector('.active-filter')?.remove();
    const labels = {refunds:['PENDING','待审退款'],returns:['RECEIVED','待验收']};
    if (state && labels[tab]?.[0] === state) $(tab).prepend(Desk.filterLabel(tab,labels[tab][1]));
    if (tab === 'products') productPages.enter();
    else productPages.leave();
    if (tab === 'sales') orderPages.enter(current);
    else orderPages.leave();
    if (catalogDirty && needsFullCatalog(tab)) {
        try { await load(); }
        catch (error) { $('message').textContent = error.message; }
        if (route().tab !== tab || $('manage').hidden) return;
    }
    if (tab === 'overview') overview();
    if (tab === 'settings') readSettings();
    if (tab === 'inventory') loadLogs();
    if (tab === 'refunds') loadRefunds();
    if (tab === 'returns' || tab === 'statistics') loadAfterSale(tab);
}
window.addEventListener('hashchange', () => {
    showTab();
    window.scrollTo(0,0);
});
window.addEventListener('pagehide', () => {
    ++deskGeneration;
    orderPages.leave();
    productPages.leave();
    ++catalogGeneration;
    ++overviewGeneration;
    $('account-menu').hidden = $('manage').hidden = true;
});
$('refresh').onclick = async () => {
    if (busy) return;
    $('refresh').disabled = true;
    try { await load(); showTab(); }
    catch (error) { $('message').textContent = error.message; }
    finally { $('refresh').disabled = false; }
};
$('new-product').onclick = () => {
    if (busy) return;
    if (!$('editor').hidden && !editing) {
        $('editor').open = true;
        editor.elements.productName.focus();
        return;
    }
    if (editing && !confirm('放弃正在编辑的商品资料，改为新增商品？')) return;
    edit(null,true);
};

function imageUrl(item) {
    return '/api/merchant/products/' + item.productId + '/image?v=' + item.editVersion;
}

$('reload-product').onclick = async () => {
    const old = editing;
    try {
        const latest = await productPages.latest(old.productId);
        if (editing !== old) return;
        edit(latest);
        $('message').textContent = '已读取最新商品资料，请核对价格后重新编辑。';
    } catch (error) { $('edit-error').textContent = error.message; }
};

const stockDrafts = new Map();
const stockReceipts = new WeakMap();
function bindStock(form, productId) {
    const path = 'products/' + productId;
    const key = 'stock:' + store.ownerId + ':' + store.shopId + ':' + path;
    const button = form.querySelector('button');
    const result = form.querySelector('small');
    const {delta, reason} = form.elements;
    const draft = stockDrafts.get(key);
    if (draft) {
        delta.value = draft.delta;
        reason.value = draft.reason;
    }
    delta.oninput = reason.oninput = () => {
        if (delta.value || reason.value) stockDrafts.set(key,{delta:delta.value,reason:reason.value});
        else stockDrafts.delete(key);
    };
    let original;
    function render(pending) {
        original = pending;
        delta.readOnly = reason.readOnly = Boolean(pending);
        button.textContent = pending ? '重试原调整' : '调整';
        if (pending) {
            delta.value = pending.delta;
            reason.value = pending.reason;
            result.textContent = '未收到确认。重试会沿用原请求号，已入账的调整不会重复执行。';
        }
    }
    stockReceipts.set(form,(confirmed,message) => {
        render(null);
        if (confirmed) form.reset();
        result.textContent = message;
    });
    // 翻页可能已经重建同一商品的表单。先同步当前行，不能依赖接下来的目录回读。
    function finish(confirmed,message) {
        sessionStorage.removeItem(key);
        if (confirmed) stockDrafts.delete(key);
        else stockDrafts.set(key,{delta:original.delta,reason:original.reason});
        const row = $('items').querySelector('[data-product-id="' + productId + '"]');
        stockReceipts.get(row?.querySelector('.adjust'))?.(confirmed,message);
    }
    try {
        // 已提交但尚未确认的调整跨页仍是原请求，不能还原成允许新建请求的草稿。
        const pending = draft?.requestId ? draft : JSON.parse(sessionStorage.getItem(key));
        if (pending) stockDrafts.set(key,pending);
        render(pending);
    }
    catch {
        button.disabled = true;
        result.textContent = '浏览器无法保存请求号，请允许网站存储后刷新。';
    }
    form.onsubmit = async event => {
        event.preventDefault();
        if (busy || button.disabled || !$('items').contains(form)) return;
        let saved;
        try { saved = sessionStorage.getItem(key); }
        catch { saved = undefined; }
        // 重试必须与当时展示的整份载荷相同。存储被清除或替换时绝不创建新请求号。
        if (original ? !original.requestId || saved !== JSON.stringify(original) : saved !== null) {
            stockDrafts.delete(key);
            button.disabled = true;
            result.textContent = '调整记录已变化，请刷新并核对库存流水。';
            return;
        }
        if (Number(delta.value) === 0) {
            result.textContent = '调整量不能为 0。';
            return;
        }
        busy = button.disabled = true;
        let payload;
        try {
            payload = original || {
                delta:delta.value, reason:reason.value.trim(), requestId:crypto.randomUUID()
            };
            sessionStorage.setItem(key, JSON.stringify(payload));
            stockDrafts.set(key,payload);
            render(payload);
            result.textContent = '正在提交…';
            await request(path + '/stock', 'POST', payload);
            finish(true,'库存已确认，可在库存流水中查看。');
            $('message').textContent = '库存已确认，可在库存流水中查看。';
            try { await reloadProducts(); }
            catch { $('message').textContent = '调整已确认，最新库存读取失败，请刷新。'; }
        } catch (error) {
            if (error.status === 400 || error.status === 404 || error.status === 409) {
                finish(false,error.message);
            } else if (payload && delta.readOnly) render(payload);
            else result.textContent = '无法保存请求号，未发送调整。请使用 localhost 并允许网站存储。';
        } finally { busy = button.disabled = false; }
    };
}

let logGeneration = 0, ledger = [];
function logPath(before) {
    const params = new URLSearchParams();
    if ($('log-product').value) params.set('productId', $('log-product').value);
    if (before) params.set('before',before);
    return 'stock-logs?' + params;
}

function logRow(row) {
    const sources = {OPENING:'期初', MANUAL:'手动调整', SALE:'历史销售', REFUND:'退款回补', RESERVE:'下单预占', RELEASE:'释放预占'};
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
    return article;
}

function renderLogs(rows,live,before) {
    const more = $('log-more');
    // 流水按编号倒序。同步第一页时保留“加载更早记录”已经展开的历史和游标。
    if (live && rows.length === 50 && ledger.some(item => item.logId === rows.at(-1).logId)) {
        ledger = rows.concat(ledger.filter(item => item.logId < rows.at(-1).logId));
    } else {
        ledger = before ? ledger.concat(rows) : rows;
        more.hidden = rows.length < 50;
    }
    DeskLive.rows($('log-list'),ledger,'logId',logRow,null,live || Boolean(before));
    const text = ledger.length ? '' : '暂无库存流水。';
    if ($('log-status').textContent !== text) $('log-status').textContent = text;
    more.onclick = () => loadLogs(ledger.at(-1).logId);
}

async function loadLogs(before) {
    const generation = ++logGeneration;
    if (!before) {
        ledger = [];
        $('log-list').replaceChildren();
    }
    $('log-more').hidden = true;
    $('log-status').textContent = '正在读取…';
    try {
        const rows = await request(logPath(before));
        if (generation === logGeneration) renderLogs(rows,false,before);
    } catch (error) {
        if (generation !== logGeneration) return;
        $('log-status').textContent = '流水读取失败，请重试。';
        $('log-more').hidden = !before;
    }
}
$('log-product').onchange = $('log-refresh').onclick = () => loadLogs();

const startLive = liveDesk.watch(topics => {
    const {tab} = route();
    const all = topics.has('*');
    const shop = all || topics.has('shop');
    const orders = all || topics.has('orders');
    const stock = all || topics.has('products');
    const returns = tab === 'returns' && (orders || shop);
    if (stock) catalogDirty = true;
    const paths = {
        catalog:(shop || (stock && needsFullCatalog(tab))) && catalogPath(tab),
        page:tab === 'products' && (stock || shop) && productPages.livePath(),
        address:(shop || returns) && 'return-address',
        overview:tab === 'overview' && (stock || orders || shop) && 'overview',
        ledger:tab === 'inventory' && stock && logPath(),
        sales:tab === 'sales' && orders && orderPages.livePath(topics.has('orders')),
        refunds:tab === 'refunds' && orders && 'refunds',
        after:returns || (tab === 'statistics' && (orders || shop)) ? tab : null
    };
    if (!Object.values(paths).some(Boolean)) return;
    return {paths,apply(data) {
        const results = [];
        if (data.catalog) results.push(applyCatalog(data.catalog,true,needsFullCatalog(tab)));
        if (data.page) results.push(productPages.apply(data.page));
        if (data.address) {
            $('address-reminder').hidden = Boolean(data.address.recipient);
            if (tab === 'settings') results.push(renderSettings(data.address,true));
        }
        if (data.overview) results.push(renderOverview(data.overview,true));
        if (data.ledger) renderLogs(data.ledger,true);
        if (data.sales) results.push(orderPages.apply(data.sales));
        if (data.refunds) results.push(renderRefunds(data.refunds,true));
        if (data.after) results.push(renderAfterSale(tab,data.after,data.address,true));
        if (results.includes(false)) return false;
    }};
});
