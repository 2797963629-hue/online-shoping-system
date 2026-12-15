const $ = id => document.getElementById(id);
const tabs = [...document.querySelectorAll('[data-tab]')];
const actions = {
    SHOP_PAUSE:'暂停营业', SHOP_RESUME:'恢复营业', PRODUCT_BLOCK:'平台下架', PRODUCT_UNBLOCK:'解除限制',
    APPLICATION_APPROVE:'同意开店', APPLICATION_REJECT:'拒绝申请', CATEGORY_CREATE:'添加分类'
};
const forms = {shops:$('shop-filter'), products:$('product-filter'), logs:$('log-filter')};
const dateText = value => value.replace('T',' ').slice(0,19);
const money = value => '¥' + Number(value).toFixed(2);
const pageSize = 10;
let dashboard, sequence = 0, saving = false;
let pending;

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function button(label, onClick, style='text-button') {
    const node = el('button', label, style);
    node.type = 'button';
    node.onclick = onClick;
    return node;
}

function group(...elements) {
    const node = el('div', null, 'operations');
    node.append(...elements);
    return node;
}

function badge(text, tone) {
    return el('span', text, 'badge ' + tone);
}

function options(select, label, pairs) {
    select.replaceChildren(new Option(label, ''), ...pairs.map(([key, value]) => new Option(value, key)));
}

function titleCell(name, id) {
    const cell = el('div', null, 'identity');
    cell.append(el('strong', name), el('small', '编号 ' + id));
    return cell;
}

async function request(path, method = 'GET', data) {
    const response = await fetch('/api/admin/' + path, {
        method, cache:'no-store', headers:data ? {'Content-Type':'application/json'} : {}, body:JSON.stringify(data)
    });
    if ([401,403].includes(response.status)) {
        $('platform').hidden = true;
        $('login').hidden = false;
        $('detail').close();
        $('decision').close();
        dashboard = null;
        throw new Error('请使用平台管理员账号登录。');
    }
    if (!response.ok) {
        const problem = await response.json().catch(() => ({}));
        throw new Error(problem.detail || '操作失败，请刷新后重试。');
    }
    if (method === 'GET') return response.json();
}

// 链接携带筛选和页码，从店铺进入商品监管后可用浏览器后退回到原列表。
function go(tab, filters={}, replace=false) {
    const params = new URLSearchParams(filters);
    for (const [key, value] of [...params]) if (!value) params.delete(key);
    const hash = '#' + tab + (params.size ? '?' + params : '');
    const switching = route()[0] !== tab;
    if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
    render(switching);
}

function route() {
    const [tab, query] = location.hash.slice(1).split('?');
    return [tabs.find(t => t.id === tab)?.id || 'applications', new URLSearchParams(query)];
}

function table(headers, rows) {
    const grid = el('table');
    const header = grid.createTHead().insertRow();
    for (const label of headers) {
        const th = el('th', label);
        th.scope = 'col';
        header.append(th);
    }
    const body = grid.createTBody();
    for (const row of rows) {
        const tr = body.insertRow();
        row.forEach((value, i) => {
            const td = tr.insertCell();
            td.dataset.label = headers[i];
            td.append(value);
        });
    }
    return grid;
}

function listing(id, title, headers, rows, total, page, filters) {
    const holder = $(id);
    const [tab, params] = route();
    const last = Math.max(1, Math.ceil(total / pageSize));
    if (page > last) {
        params.set('page', last);
        go(tab, params, true);
        return;
    }
    const summary = el('div', null, 'list-summary');
    const count = el('span', title + ' ');
    count.append(el('strong', total), ' 条');
    summary.append(count);
    if (filters) summary.append(filters);
    holder.replaceChildren(summary);
    if (!rows.length) {
        holder.append(el('p', tab === 'logs' ? '暂无对应的操作记录。' : '没有符合条件的记录，请调整筛选条件。', 'empty'));
        return;
    }
    holder.append(table(headers, rows));
    const pager = el('nav', null, 'pager');
    pager.setAttribute('aria-label', '分页');
    function jump(label, target) {
        const control = button(label, () => {
            params.set('page', target);
            go(tab, params);
            forms[tab].scrollIntoView({block:'nearest'});
        }, 'action');
        control.disabled = target < 1 || target > last;
        return control;
    }
    pager.append(jump('上一页', page-1), el('span', '第 ' + page + ' / ' + last + ' 页'), jump('下一页',page+1));
    holder.append(pager);
}

function details(title, fields, controls, image) {
    const list = el('dl');
    for (const [key, value] of fields) {
        const dd = el('dd');
        dd.append(value);
        list.append(el('dt', key), dd);
    }
    $('detail-title').textContent = title;
    $('detail-body').replaceChildren(list, controls);
    if (image) $('detail-body').prepend(image);
    $('detail').showModal();
}

function decide(label, subject, effect, required, path, body) {
    $('detail').close();
    pending = {path, body};
    $('decision-form').reset();
    $('decision-title').textContent = label;
    $('subject').textContent = subject;
    $('effect').textContent = effect;
    $('reason-label').textContent = required ? '处理原因（必填，商家可见）' : '操作备注（选填）';
    $('reason').required = required;
    if (body.decision) $('reason-label').textContent = '拒绝原因（必填，申请人可见）';
    $('reason').placeholder = required ? '说明原因和需要整改的内容，最多 200 字' : '最多 200 字';
    $('decision-error').textContent = '';
    $('confirm').textContent = '确认' + label;
    $('decision').showModal();
    $('reason').focus();
}

function shopControl(shop) {
    const pause = Boolean(shop.enabled);
    const label = pause ? actions.SHOP_PAUSE : actions.SHOP_RESUME;
    return button(label, () => decide(label, shop.shopName + ' · 店铺编号 ' + shop.shopId,
        pause ? '全店商品将从顾客目录隐藏，已有订单仍可发货、收货和退款。'
              : '恢复后仅展示商家已上架、且未被平台限制的商品。',
        pause, 'shops/' + shop.shopId, {enabled:!pause, expectedLogId:shop.lastLogId}), 'text-button accent');
}

function viewProducts(shop) {
    return button('查看商品', () => {
        $('detail').close();
        go('products', {shopId:shop.shopId});
    });
}

function shopDetail(s) {
    const fields = [['店铺编号',s.shopId], ['店主账号',s.loginName], ['开店时间',dateText(s.createdAt)],
        ['店铺简介',s.introduction], ['营业状态',s.enabled ? '营业中' : '已暂停'],
        ['商品总数',s.productCount], ['顾客可见',s.visibleCount], ['平台下架',s.blockedCount]];
    if (!s.enabled) fields.push(['暂停原因',s.pauseReason || '此前未记录原因']);
    details(s.shopName, fields, group(viewProducts(s),shopControl(s)));
}

function shopList(params, page) {
    const term = (params.get('keyword') || '').toLowerCase();
    const enabled = params.get('enabled');
    const stores = dashboard.shops.filter(s => (!enabled || String(s.enabled) === enabled) &&
        (s.shopName.toLowerCase().includes(term) || s.loginName.toLowerCase().includes(term) || String(s.shopId) === term));
    const rows = stores.slice((page-1)*pageSize,page*pageSize).map(s => [
        titleCell(s.shopName,s.shopId),s.loginName,s.productCount,s.visibleCount,
        badge(s.enabled ? '营业中' : '已暂停', s.enabled ? 'good' : 'warning'),
        group(button('查看详情', () => shopDetail(s)), viewProducts(s), shopControl(s))
    ]);
    listing('shop-list','店铺共',['店铺','店主账号','商品数量','顾客可见','营业状态','操作'],rows,stores.length,page);
}

function productControl(p) {
    const block = !p.blocked;
    const label = block ? actions.PRODUCT_BLOCK : actions.PRODUCT_UNBLOCK;
    return button(label, () => decide(label, p.shopName + ' · ' + p.productName + '（编号 ' + p.productId + '）',
        block ? '顾客将无法购买此商品。其他商品和已有订单不受影响。'
              : '解除后仍遵循店铺营业状态及商家原有的上下架设置。',
        block,'products/' + p.productId + '/moderation',{blocked:block,expectedLogId:p.lastLogId}), 'text-button accent');
}

function productDetail(p) {
    const fields = [['商品编号',p.productId],['所属店铺',p.shopName],['商品分类',p.categoryName],
        ['当前单价',money(p.unitPrice)],['库存',p.stockQty + ' 件'],['销售状态',productStatusLabels[p.status]],
        ['商家设置',p.isActive ? '已上架' : '已下架'],['平台限制',p.blocked ? '已限制' : '无限制'],
        ['店铺状态',p.enabled ? '营业中' : '已暂停']];
    if (p.blocked) fields.push(['下架原因',p.blockReason || '此前未记录原因']);
    if (!p.enabled) fields.push(['暂停原因',dashboard.shops.find(s=>s.shopId===p.shopId)?.pauseReason || '此前未记录原因']);
    details(p.productName,fields,group(button('查看店内商品',()=> {
        $('detail').close();
        go('products',{shopId:p.shopId});
    }),productControl(p)),photo(p));
}

function photo(p) {
    const box = el('div',null,'photo');
    if (p.hasImage) {
        const img = el('img');
        img.alt = p.productName;
        img.loading = 'lazy';
        img.src = '/api/admin/products/' + p.productId + '/image';
        box.append(img);
    } else {
        box.dataset.product = p.productId;
        const index = p.productId >= 1001 && p.productId <= 1008 ? p.productId-1001 : 8;
        box.style.setProperty('--x', (index%3)*50 + '%');
        box.style.setProperty('--y', Math.floor(index/3)*50 + '%');
    }
    return box;
}

function productList(result, params) {
    const tone = {ON_SALE:'good', SOLD_OUT:'empty-stock', BLOCKED:'warning', SHOP_PAUSED:'warning'};
    const rows = result.items.map(p => {
        const cell = el('div',null,'product-name');
        cell.append(photo(p),titleCell(p.productName,p.productId));
        return [cell,button(p.shopName, () => go('products',{shopId:p.shopId})),p.categoryName,
            money(p.unitPrice),p.stockQty,badge(productStatusLabels[p.status],tone[p.status] || 'muted'),
            group(button('查看详情',()=>productDetail(p)), productControl(p))];
    });
    const shop = dashboard.shops.find(s => String(s.shopId) === params.get('shopId'));
    const chip = shop && button('店铺 · ' + shop.shopName + '　×', () => {
        params.delete('shopId');
        params.delete('page');
        go('products',params);
    }, 'chip');
    if (chip) chip.title = '清除店铺筛选';
    listing('product-list','商品共',['商品','所属店铺','分类','单价','库存','销售状态','操作'],rows,result.total,result.page,chip);
}

function logList(result) {
    const rows = result.items.map(l => [
        dateText(l.createdAt), l.loginName, actions[l.actionType],
        titleCell(l.targetName,l.productId ?? l.applicationId ?? l.categoryId ?? l.shopId),
        l.shopName || '—', l.reason || '—'
    ]);
    listing('log-list','操作共',['操作时间','管理员','操作类型','操作对象','关联店铺','原因或备注'],rows,result.total,result.page);
}

function applicationRow(a) {
    const status = {PENDING:'待审核', APPROVED:'已通过', REJECTED:'已拒绝'};
    const item = el('article', null, 'application');
    item.append(el('h3', a.shopName + ' · ' + status[a.status]),
        el('p', a.loginName + ' · ' + dateText(a.requestedAt) + ' · ' + a.introduction));
    if (a.status === 'PENDING') {
        const path = 'applications/' + a.applicationId;
        item.append(group(button('同意开店', () => change(path,'PUT',{decision:'APPROVED'}), 'action'),
            button('拒绝申请', () => decide('拒绝申请', a.shopName, '申请人可以查看原因并重新提交申请。',
                true, path, {decision:'REJECTED'}),'text-button accent')));
    } else if (a.rejectionReason) item.append(el('p', '拒绝原因：' + a.rejectionReason));
    return item;
}

function fillFilters(tab, params) {
    if (tab === 'products') {
        const form = forms.products;
        options(form.elements.shopId,'全部店铺',dashboard.shops.map(s=>[s.shopId,s.shopName]));
        options(form.elements.categoryId,'全部分类',dashboard.categories.map(c=>[c.categoryId,c.categoryName]));
        options(form.elements.status,'全部商品状态',Object.entries(productStatusLabels));
    }
    if (tab === 'logs') options(forms.logs.elements.namedItem('action'),'全部操作',Object.entries(actions));
    for (const field of forms[tab]?.elements || []) {
        if (field.name) field.value = params.get(field.name) || '';
    }
}

async function render(refresh=false, message='') {
    const current = ++sequence;
    const [tab, params] = route();
    const page = Math.max(1,parseInt(params.get('page'),10) || 1);
    const holder = {shops:'shop-list',products:'product-list',logs:'log-list',applications:'applications',categories:'category-list',disputes:'disputes',statistics:'statistics'}[tab];
    $('message').textContent = '';
    $('detail').close();
    $('decision').close();
    for (const section of tabs) section.hidden = section.id !== tab;
    for (const link of document.querySelectorAll('.work-tabs a'))
        link.setAttribute('aria-current', link.hash === '#' + tab ? 'page' : 'false');
    $(holder).replaceChildren(el('p','正在读取…','empty'));
    try {
        if (refresh || !dashboard) {
            const data = await request('platform');
            if (sequence !== current) return;
            dashboard = data;
        }
        $('login').hidden = true;
        $('platform').hidden = false;
        fillFilters(tab,params);
        if (tab === 'shops') shopList(params,page);
        if (tab === 'categories') {
            const rows = dashboard.categories.map(c => [c.categoryId,c.categoryName]);
            $(holder).replaceChildren(table(['分类编号','分类名称'],rows));
        }
        if (tab === 'applications') {
            const cards = dashboard.applications.map(applicationRow);
            $(holder).replaceChildren(...(cards.length ? cards : [el('p','暂无入驻申请。','empty')]));
        }
        if (tab === 'disputes' || tab === 'statistics') {
            const rows = await request(tab);
            if (sequence !== current) return;
            if (tab === 'statistics') afterSale.statistics($(holder),rows,true);
            else afterSale.queue($(holder),rows,true,() => render(true,'已更新争议记录。'));
        }
        if (tab === 'products' || tab === 'logs') {
            const query = new URLSearchParams(params);
            query.set('page',page);
            query.set('pageSize',pageSize);
            const data = await request(tab + '?' + query);
            if (sequence !== current) return;
            if (tab === 'products') productList(data,params);
            else logList(data);
        }
        if (sequence === current) $('message').textContent = message;
    } catch (error) {
        if (sequence !== current) return;
        $(holder).replaceChildren();
        $('message').textContent = message + (error instanceof TypeError ? '连接中断，请刷新。' : error.message);
    }
}

async function change(path, method, data) {
    if (saving) return;
    saving = true;
    $('platform').inert = true;
    $('refresh').disabled = $('confirm').disabled = $('cancel').disabled = true;
    $('reason').readOnly = true;
    try {
        await request(path,method,data);
        if (path === 'categories') $('category').reset();
        await render(true,'操作已完成。');
    } catch (error) {
        const target = $('decision').open ? $('decision-error') : $('message');
        target.textContent = error instanceof TypeError ? '未收到处理结果，请刷新后核对状态和日志。' : error.message;
    } finally {
        $('platform').inert = false;
        $('refresh').disabled = $('confirm').disabled = $('cancel').disabled = false;
        $('reason').readOnly = saving = false;
    }
}

$('decision-form').onsubmit = event => {
    event.preventDefault();
    const reason = $('reason').value.trim();
    if ($('reason').required && !reason) {
        $('decision-error').textContent = '请填写处理原因。';
        return;
    }
    const {path,body} = pending;
    change(path,'PUT',body.decision ? {...body,rejectionReason:reason} : {...body,reason});
};
$('decision').oncancel = event => { if (saving) event.preventDefault(); };
$('cancel').onclick = () => $('decision').close();
$('detail').querySelector('button').onclick = () => $('detail').close();
$('category').onsubmit = event => {
    event.preventDefault();
    change('categories','POST',{name:$('category').elements.namedItem('name').value});
};
for (const [tab,form] of Object.entries(forms)) {
    form.onsubmit = event => {
        event.preventDefault();
        const params = new URLSearchParams(new FormData(form));
        if (params.has('keyword')) params.set('keyword',params.get('keyword').trim());
        go(tab,params);
    };
    form.onreset = event => { event.preventDefault(); go(tab); };
    form.onchange = event => { if (event.target.tagName === 'SELECT') form.requestSubmit(); };
}
for (const link of document.querySelectorAll('.work-tabs a')) {
    link.onclick = event => {
        if (event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.preventDefault();
        go(link.hash.slice(1));
    };
}
$('refresh').onclick = () => render(true);
window.addEventListener('hashchange', () => render(true));
window.addEventListener('pageshow', () => render(true));
window.addEventListener('pagehide', () => {
    ++sequence;
    dashboard = null;
    $('detail').close();
    $('decision').close();
    $('platform').hidden = true;
});
