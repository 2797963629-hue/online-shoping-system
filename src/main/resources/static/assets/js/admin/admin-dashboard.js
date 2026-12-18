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

function options(select, label, pairs, live=false) {
    return DeskLive.render(select,pairs,live,() => {
        const previous = select.value;
        select.replaceChildren(new Option(label, ''), ...pairs.map(([key, value]) => new Option(value, key)));
        if (previous && pairs.some(([key]) => String(key) === previous)) select.value = previous;
    });
}

function titleCell(name, id) {
    const cell = el('div', null, 'identity');
    cell.append(el('strong', name), el('small', '编号 ' + id));
    return cell;
}

let accessLost = false, identifying;
const liveDesk = DeskLive.connect('admin',$('platform'),() => saving || $('detail').open || $('decision').open,() => {
    // 未读角标、业务接口和监控请求都可能先发现账号已切换。
    accessLost = true;
    ++sequence;
    identifying?.abort();
    dashboard = null;
    operations.leave();
});
const operations = createOperations($('operations'),liveDesk);
const request = liveDesk.track(async (path, method = 'GET', data, signal) => {
    const started = sequence;
    const response = await fetch(path === 'identity' ? '/api/me' : '/api/admin/' + path, {
        method, cache:'no-store', headers:{...liveDesk.headers(),...(data ? {'Content-Type':'application/json'} : {})},
        body:JSON.stringify(data),signal
    });
    signal?.throwIfAborted();
    if ([401,403].includes(response.status)) {
        // 旧页面的读取结果不能终止新页面已经核实的会话。写操作仍须立即处理失效。
        if (method !== 'GET' || started === sequence) liveDesk.deny(response.status);
        throw new Error('请使用平台管理员账号登录。');
    }
    if (!response.ok) {
        const problem = await response.json().catch(() => ({}));
        throw new Error(problem.detail || '操作失败，请刷新后重试。');
    }
    if (method === 'GET') return response.json();
});

async function monitorIdentity() {
    const check = identifying = new AbortController();
    const timeout = setTimeout(() => check.abort(),15000);
    $('message').textContent = '正在核对管理员身份…';
    try {
        const cancelled = new Promise((_,reject) => {
            check.signal.addEventListener('abort',() => reject(check.signal.reason),{once:true});
        });
        return await Promise.race([request('identity','GET',undefined,check.signal),cancelled]);
    } finally {
        clearTimeout(timeout);
        if (identifying === check) identifying = null;
    }
}

// 链接携带筛选和页码，从店铺进入商品监管后可用浏览器后退回到原列表。
function go(tab, filters={}, replace=false) {
    const params = new URLSearchParams(filters);
    for (const [key, value] of [...params]) if (!value) params.delete(key);
    const hash = '#' + tab + (params.size ? '?' + params : '');
    const switching = route()[0] !== tab;
    if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](null, '', hash);
    if (switching) window.scrollTo(0,0);
    render(switching);
}

function route() {
    const [tab, query] = location.hash.slice(1).split('?');
    return [tabs.find(t => t.id === tab)?.id || 'overview', new URLSearchParams(query)];
}

const table = Desk.table;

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
    const copy = value => el('span',value?.trim() ? value : '未填写','product-copy');
    const fields = [['商品编号',p.productId],['所属店铺',p.shopName],['商品分类',p.categoryName],
        ['当前单价',money(p.unitPrice)],['库存',p.stockQty + ' 件'],['销售状态',productStatusLabels[p.status]],
        ['商家设置',p.isActive ? '已上架' : '已下架'],['平台限制',p.blocked ? '已限制' : '无限制'],
        ['店铺状态',p.enabled ? '营业中' : '已暂停']];
    if (p.blocked) fields.push(['下架原因',p.blockReason || '此前未记录原因']);
    if (!p.enabled) fields.push(['暂停原因',dashboard.shops.find(s=>s.shopId===p.shopId)?.pauseReason || '此前未记录原因']);
    fields.push(['商品描述',copy(p.description)],['商品规格',copy(p.specifications)]);
    details(p.productName,fields,group(button('查看店内商品',()=> {
        $('detail').close();
        go('products',{shopId:p.shopId});
    }),productControl(p)),photo(p));
}

function photo(p) {
    return Gogo.picture(p,'/api/admin/products/' + p.productId + '/image');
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

function productChoices(live) {
    const fields = forms.products.elements;
    const shops = options(fields.shopId,'全部店铺',dashboard.shops.map(s=>[s.shopId,s.shopName]),live);
    const categories = options(fields.categoryId,'全部分类',dashboard.categories.map(c=>[c.categoryId,c.categoryName]),live);
    if (shops === false || categories === false) return false;
}
function fillFilters(tab, params) {
    if (tab === 'products') {
        productChoices(false);
        options(forms.products.elements.status,'全部商品状态',Object.entries(productStatusLabels));
    }
    if (tab === 'logs') options(forms.logs.elements.namedItem('action'),'全部操作',Object.entries(actions));
    for (const field of forms[tab]?.elements || []) {
        if (field.name) field.value = params.get(field.name) || '';
    }
}

// 保留当前队列和标签节点。只有正在查看争议时才获取争议详情。
let inboxView;
function inbox(data) {
    const bar = el('div',null,'queue-tabs');
    const box = Desk.panel(bar,'#applications','查看全部');
    box.classList.add('inbox');
    const list = el('div');
    list.setAttribute('aria-live','polite');
    box.append(list);
    const entries = button('入驻审核', () => select(false),'');
    const appeals = button('售后争议', () => select(true),'');
    entries.append(el('span',data.pendingApplicationCount));
    appeals.append(el('span',data.pendingDisputeCount));
    bar.append(entries,appeals);
    const view = {entries,appeals,list,disputes:false};
    inboxView = view;
    let generation = 0;
    async function select(disputes) {
        const current = ++generation;
        view.disputes = disputes;
        entries.setAttribute('aria-pressed',String(!disputes));
        appeals.setAttribute('aria-pressed',String(disputes));
        box.querySelector('.more').href = disputes ? '#disputes' : '#applications';
        DeskLive.forget(list);
        list.replaceChildren(Desk.empty('正在读取…'));
        try {
            const rows = disputes ? await request('disputes') : dashboard.applications;
            if (current === generation && inboxView === view) renderInbox(rows,false);
        } catch {
            if (current === generation) list.replaceChildren(Desk.empty('读取失败，请刷新重试。'));
        }
    }
    select(false);
    return box;
}

function renderInbox(rows,live) {
    const {disputes,list} = inboxView;
    const tab = disputes ? 'disputes' : 'applications';
    const pending = rows.filter(row => row.status === 'PENDING').slice(0,3);
    return DeskLive.render(list,[disputes,pending],live,() => {
        const display = pending.map(row => {
            const cell = el('div',row.shopName,'pending-shop');
            cell.prepend(Desk.disc(disputes ? 'scale' : 'shop','amber'));
            const key = disputes ? 'disputeId' : 'applicationId';
            const action = Gogo.link('#' + tab + '?' + key + '=' + row[key],disputes ? '去处理' : '去审核',null,'outline-link');
            const applicant = el('span',row.loginName,'applicant-name');
            applicant.title = row.loginName || '';
            return [cell,disputes ? row.orderId : applicant,Desk.stamp(row.requestedAt),action];
        });
        const headers = disputes ? ['相关店铺','订单号','介入时间','操作'] : ['申请店铺','申请人','申请时间','操作'];
        list.replaceChildren(display.length ? table(headers,display) :
            Desk.empty(disputes ? '暂无待处理争议。' : '暂无待审核申请。'));
    });
}

function ranking(shops) {
    const panel = Desk.panel('店铺净销售额','#statistics','销售统计','累计');
    if (!shops.length) {
        panel.append(Desk.empty('暂无店铺数据。'));
        return panel;
    }
    const chart = el('div',null,'ranking');
    const peak = Math.max(0,...shops.map(s => s.netSales));
    for (const shop of shops) {
        const row = el('div',null,'rank-row');
        const track = el('span',null,'track');
        const fill = el('i');
        fill.style.width = (peak > 0 ? Math.max(0,shop.netSales) / peak * 100 : 0) + '%';
        track.append(fill);
        const money = Desk.money(shop.netSales).replace(/\.00$/,'');
        row.append(Gogo.link('#products?shopId=' + shop.shopId,shop.shopName),track,el('b',money));
        chart.append(row);
    }
    panel.append(chart);
    return panel;
}

function recentLogs(logs) {
    const panel = Desk.panel('近期操作','#logs','全部日志');
    panel.classList.add('activity');
    const rows = logs.map(entry => {
        const action = entry.actionType;
        const tone = ['PRODUCT_BLOCK','SHOP_PAUSE','APPLICATION_REJECT'].includes(action) ? 'negative' :
            action === 'CATEGORY_CREATE' ? '' : 'positive';
        return [Desk.stamp(entry.createdAt),entry.loginName,el('span',actions[action] || action,'log-label ' + tone),
            entry.targetName,entry.reason || '—'];
    });
    panel.append(rows.length ? table(['操作时间','管理员','操作类型','操作对象','原因或备注'],rows) :
        Desk.empty('暂无操作记录。'));
    return panel;
}

function overview(data,live,disputes) {
    const root = $('overview');
    if (!live || !inboxView) {
        const pair = el('div',null,'overview-pair');
        pair.append(inbox(data),el('section'));
        root.replaceChildren(el('div'),pair,el('section'));
        live = false;
    }
    const pair = root.children[1];
    const counts = [data.pendingApplicationCount,data.pendingDisputeCount,data.enabledShopCount,data.onSaleCount];
    const metrics = DeskLive.render(root.firstElementChild,counts,live,() => {
        const cards = Desk.metrics([
            ['待审入驻',data.pendingApplicationCount,'applications','orange','#applications?status=PENDING'],
            ['待处理争议',data.pendingDisputeCount,'scale','red','#disputes?status=PENDING'],
            ['营业中店铺',data.enabledShopCount,'shop','blue','#shops?enabled=1'],
            ['在售商品',data.onSaleCount,'box','green','#products?status=ON_SALE']
        ],'admin-cards');
        root.firstElementChild.className = cards.className;
        root.firstElementChild.replaceChildren(...cards.children);
        inboxView.entries.lastElementChild.textContent = data.pendingApplicationCount;
        inboxView.appeals.lastElementChild.textContent = data.pendingDisputeCount;
    });
    const rows = inboxView.disputes ? disputes : dashboard.applications;
    const queue = live && rows ? renderInbox(rows,true) : undefined;
    const chart = DeskLive.render(pair.lastElementChild,data.topShops,live,() => {
        const panel = ranking(data.topShops);
        pair.lastElementChild.className = panel.className;
        pair.lastElementChild.replaceChildren(...panel.children);
    });
    const logs = DeskLive.render(root.lastElementChild,data.recentLogs,live,() => {
        const panel = recentLogs(data.recentLogs);
        root.lastElementChild.className = panel.className;
        root.lastElementChild.replaceChildren(...panel.children);
    });
    if ([metrics,queue,chart,logs].includes(false)) return false;
}

function selectCases(tab,params,rows) {
    const orderId = params.get('orderId');
    if (tab === 'disputes' && /^\d+$/.test(orderId || '')) {
        if (!$(tab).querySelector('.active-filter')) $(tab).prepend(Desk.filterLabel(tab,'订单 ' + orderId + ' 的争议'));
        return rows.filter(row => String(row.orderId) === orderId);
    }
    const key = tab === 'applications' ? 'applicationId' : 'disputeId';
    const value = params.get(key);
    if (value) {
        if (!$(tab).querySelector('.active-filter')) $(tab).prepend(Desk.filterLabel(tab,(tab === 'applications' ? '入驻申请 ' : '售后争议 ') + value));
        return rows.filter(r => String(r[key]) === value);
    }
    if (params.get('status') === 'PENDING') {
        if (!$(tab).querySelector('.active-filter')) $(tab).prepend(Desk.filterLabel(tab,tab === 'applications' ? '待审入驻' : '待处理争议'));
        return rows.filter(r => r.status === 'PENDING');
    }
    return rows;
}

const holders = {overview:'overview',operations:'operations',shops:'shop-list',products:'product-list',logs:'log-list',
    applications:'applications',categories:'category-list',disputes:'disputes',statistics:'statistics',messages:'messages'};

function activeView() {
    const [tab,params] = route();
    const page = Math.max(1,parseInt(params.get('page'),10) || 1);
    let path;
    if (tab === 'products' || tab === 'logs') {
        const query = new URLSearchParams(params);
        query.set('page',page);
        query.set('pageSize',pageSize);
        path = tab + '?' + query;
    } else if (['overview','disputes','statistics'].includes(tab)) path = tab;
    return {tab,params,page,path,holder:$(holders[tab])};
}

function renderContent(view,data,live,disputes) {
    const {tab,params,page,holder} = view;
    // 最后一页清空时列表会回退页码。先等用户提交筛选，避免回退覆盖尚未提交的查询。
    if (live && page > 1 && forms[tab] && [...forms[tab].elements].some(field =>
        field.name && (field === document.activeElement || field.value !== (params.get(field.name) || '')))) return false;
    if (tab === 'overview') return overview(data,live,disputes);
    if (tab === 'disputes') {
        let cases = holder.querySelector('.dispute-list');
        if (!cases) {
            cases = el('div',null,'dispute-list');
            holder.replaceChildren(cases);
        }
        const rows = selectCases(tab,params,data);
        return DeskLive.queue(cases,rows,true,() => render(true,'已更新争议记录。'),null,live);
    }
    const value = {shops:dashboard.shops,categories:dashboard.categories,applications:dashboard.applications}[tab] ?? data;
    return DeskLive.render(holder,[location.hash,value],live,() => {
        if (tab === 'shops') shopList(params,page);
        if (tab === 'categories') {
            const rows = dashboard.categories.map(c => [c.categoryId,c.categoryName]);
            holder.replaceChildren(table(['分类编号','分类名称'],rows));
        }
        if (tab === 'applications') {
            holder.replaceChildren();
            const cards = selectCases(tab,params,dashboard.applications).map(applicationRow);
            holder.append(...(cards.length ? cards : [el('p','暂无匹配的入驻申请。','empty')]));
        }
        if (tab === 'statistics') afterSale.statistics(holder,data,true);
        if (tab === 'products') productList(data,params);
        if (tab === 'logs') logList(data);
    });
}

async function render(refresh=false, message='') {
    if (accessLost) return;
    identifying?.abort();
    liveDesk.invalidate();
    const current = ++sequence;
    const view = activeView();
    const {tab,params,holder,path} = view;
    if (tab !== 'operations') operations.leave();
    $('message').textContent = '';
    $('detail').close();
    $('decision').close();
    Desk.activate(tab);
    inboxView = null;
    if (tab !== 'messages') liveDesk.leaveMessages();
    if (tab === 'messages' && dashboard) return liveDesk.openMessages();
    if (tab === 'operations' && !$('platform').hidden) return operations.enter();
    DeskLive.forget(holder);
    holder.replaceChildren(el('p','正在读取…','empty'));
    try {
        if (tab === 'operations') {
            // 直达监控只需绑定当前管理员，无需读取店铺和顾客申请列表。
            const identity = await monitorIdentity();
            if (sequence !== current) return;
            if (identity.roleCode !== 'admin') return liveDesk.deny(403);
            liveDesk.identify(identity.userId);
            Desk.account(identity);
            $('message').textContent = '';
        } else if (refresh || !dashboard) {
            const [data,identity] = await Promise.all([request('platform'),!dashboard && request('identity')]);
            if (sequence !== current) return;
            if (identity) {
                liveDesk.identify(identity.userId);
                Desk.account(identity);
            }
            dashboard = data;
        }
        $('login').hidden = true;
        $('platform').hidden = false;
        $('account-menu').hidden = false;
        if (tab === 'operations') return operations.enter();
        if (tab === 'messages') return liveDesk.openMessages();
        fillFilters(tab,params);
        const data = path && await request(path);
        if (sequence !== current) return;
        renderContent(view,data,false);
        if (sequence === current) $('message').textContent = message;
    } catch (error) {
        if (sequence !== current) return;
        holder.replaceChildren();
        if (tab === 'operations') {
            const text = error.name === 'AbortError' ? '核对管理员身份超时。' : '无法核对管理员身份。';
            $('message').replaceChildren(text + '　',button('重试',() => render(true),'action'));
            return;
        }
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
$('refresh').onclick = () => route()[0] === 'operations' ? operations.refresh() : render(true);
window.addEventListener('hashchange', () => {
    window.scrollTo(0,0);
    render(true);
});
window.addEventListener('pageshow', () => render(true));
window.addEventListener('pagehide', () => {
    ++sequence;
    identifying?.abort();
    dashboard = null;
    $('detail').close();
    $('decision').close();
    $('account-menu').hidden = $('platform').hidden = true;
});

liveDesk.watch(topics => {
    const view = activeView();
    const {tab,path} = view;
    const platform = topics.has('*') || topics.has('platform');
    const orders = topics.has('*') || topics.has('orders');
    const products = topics.has('*') || topics.has('products');
    const relevant = {
        overview:platform || products || orders,
        applications:platform, shops:platform || products, categories:platform,
        products:platform || products, logs:platform, disputes:orders, statistics:orders || platform
    };
    if (!relevant[tab]) return;
    const paths = {
        platform:(tab === 'shops' || ['categories','applications'].includes(tab) ||
            (platform && ['overview','products'].includes(tab))) && 'platform',
        content:path,
        disputes:tab === 'overview' && inboxView?.disputes && orders && 'disputes'
    };
    return {paths,apply(data) {
        if (data.platform) dashboard = data.platform;
        const choices = tab === 'products' && data.platform ? productChoices(true) : undefined;
        const content = renderContent(view,data.content,true,data.disputes);
        if (choices === false || content === false) return false;
    }};
});
