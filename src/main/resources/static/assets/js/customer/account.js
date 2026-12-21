import {$, api, customer, el, feedback} from '../common/request.js?v=202612211602';
import {addressBook} from './addresses.js?v=202612211602';

const money = new Intl.NumberFormat('zh-CN',{style:'currency',currency:'CNY'});
const query = new URLSearchParams(location.search);
const view = ['account','addresses','shop'].includes(query.get('view')) ? query.get('view') : 'orders';
const orderId = query.get('orderId'), groupId = query.get('groupId');
const filter = orderId ? '?orderId=' + encodeURIComponent(orderId) :
    groupId ? '?groupId=' + encodeURIComponent(groupId) : '';
const content = $('account-content');
let account, book, subscription, progress, version = 0, expired = false;
let orders = [], clockOffset = 0;
const states = new Map([['ALL','全部订单'],['UNPAID','待付款'],['TO_SHIP','待发货'],
    ['SHIPPED','待收货'],['COMPLETED','已完成'],['AFTER','退款售后']]);
const state = states.has(query.get('state')) ? query.get('state') : 'ALL';

// 保留原有加购、立即购买、购物车和地址簿链接的登录回跳。
function legacyTarget() {
    const add = query.get('add'), buy = query.get('buy');
    if (/^\d+$/.test(add || '')) {
        query.delete('add');
        query.set('detail',add);
        return '/shop.html?' + query;
    }
    if (/^\d+$/.test(buy || '')) return '/checkout.html?productId=' + buy;
    if (query.get('next') === 'cart') return '/cart.html';
    if (query.get('next') === 'addresses') return '/profile.html?view=addresses';
}

$('logout').onclick = async () => {
    if ($('logout').disabled || $('center').hidden || !account?.userId) return;
    $('logout').disabled = true;
    try {
        await api('session','DELETE');
        location.replace('/shop.html');
    } catch (error) {
        if (error.status === 403) {
            denied(error);
            $('message').textContent = '账号已切换，未退出当前账号。';
            window.alert($('message').textContent);
            location.reload();
            return;
        }
        if (error.status === 401) return location.replace('/shop.html');
        $('message').textContent = '退出失败，请重试。';
        $('logout').disabled = false;
    }
};

function identity(data) {
    $('login-name').textContent = account.loginName;
    $('avatar').textContent = Array.from(account.loginName)[0].toUpperCase();
    $('role').textContent = data.shop ? '顾客 · 店主' : '顾客账号';
    const fields = document.querySelector('.profile-fields');
    fields.replaceChildren();
    for (const [label,value] of [['登录名',account.loginName],['用户编号',account.userId],
        ['账户角色',data.shop ? '顾客、商家' : '顾客']]) {
        fields.append(el('dt',label),el('dd',value));
    }
    for (const item of document.querySelectorAll('.center-nav [data-view]')) {
        if (item.dataset.view === view) item.setAttribute('aria-current','page');
    }
}

function showShop(data) {
    const {shop,application} = data;
    progress = JSON.stringify(data);
    identity(data);
    const banner = $('shop-banner'), area = $('shop-progress');
    const entry = $('shop-entry');
    entry.hidden = Boolean(shop) && view !== 'shop';
    entry.replaceChildren(Gogo.icon('shop'),document.createTextNode(
        shop ? '我的店铺' : application?.status === 'PENDING' ? '入驻进度' : '商家入驻'));
    banner.hidden = !shop && (!application || view === 'shop');
    banner.replaceChildren();
    area.hidden = view !== 'shop';
    area.replaceChildren();
    if (shop) {
        const intro = el('div');
        const status = el('span',shop.enabled ? '营业中' : '已暂停营业',shop.enabled ? 'open' : 'paused');
        const title = el('h3',shop.shopName);
        title.append(status);
        intro.append(title,el('small',shop.enabled ? '我的店铺 · 管理商品、发货和售后' : '仍可处理已有订单和售后'));
        const enter = Gogo.link('/merchant.html','进入商家工作台',null,'submit');
        enter.append(Gogo.icon('right'));
        banner.append(Gogo.icon('shop'),intro,enter);
        if (view === 'shop') {
            area.append(el('h2','入驻已通过'),el('p','商家工作台可处理店铺订单和顾客消息。个人购物记录仍在「我的订单」中。'),
                Gogo.link('/profile.html','返回我的订单',null,'action'));
        }
        return;
    }
    if (application) {
        const pending = application.status === 'PENDING';
        banner.append(Gogo.icon('shop'),el('strong',application.shopName + (pending ? ' · 入驻待审核' : ' · 申请未通过')),
            Gogo.link('/profile.html?view=shop',pending ? '查看进度' : '查看原因',null,'action'));
        if (pending) {
            area.append(el('h2','入驻待审核'),el('p',application.shopName),el('p',application.introduction));
            return;
        }
    }
    area.append(el('h2',application ? '修改资料并重新申请' : '申请开店'));
    const form = $('application-form').content.firstElementChild.cloneNode(true);
    if (application) {
        area.append(el('p','申请未通过，原因：' + application.rejectionReason,'feedback'));
        form.elements.shopName.defaultValue = application.shopName;
        form.elements.introduction.defaultValue = application.introduction;
    }
    const requestId = crypto.randomUUID();
    form.onsubmit = async event => {
        event.preventDefault();
        const button = form.querySelector('button');
        if (button.disabled) return;
        button.disabled = true;
        try {
            await api('me/shop-applications','POST',{...Object.fromEntries(new FormData(form)),requestId});
            await load();
        } catch (error) {
            if (!denied(error)) form.querySelector('.feedback').textContent = error.network ?
                '未收到结果，请先核对进度。' : error.message;
        } finally { button.disabled = false; }
    };
    area.append(form);
}

function refundPanel(order) {
    if (order.refundStatus) {
        const panel = el('div', undefined, 'order-refund');
        const status = {PENDING:'退款待审核', APPROVED:'已退款', REJECTED:'退款已拒绝'};
        panel.append(el('strong', status[order.refundStatus] + ' · ' + money.format(order.refundAmount)),
            el('p', '申请原因：' + order.refundReason));
        if (order.refundStatus === 'PENDING') afterSale.withdrawRefund(panel,order,load);
        if (order.rejectionReason) panel.append(el('p', '拒绝原因：' + order.rejectionReason));
        return panel;
    }
    const details = el('details', undefined, 'order-refund');
    details.append(el('summary', '申请退款'));
    const form = el('form', undefined, 'refund-form');
    const label = el('label', '退款原因');
    const reason = el('textarea');
    reason.required = true;
    reason.maxLength = 200;
    label.append(reason);
    const requestId = crypto.randomUUID();
    const submit = el('button', '提交退款申请', 'action');
    const feedback = el('p', '', 'feedback');
    feedback.setAttribute('role', 'status');
    form.append(el('p', '申请本店订单全额退款 ' + money.format(order.orderAmount) + '，由店铺审核。'), label, submit, feedback);
    form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled) return;
        submit.disabled = true;
        try {
            await api('me/orders/' + order.orderId + '/refund','PUT',{requestId,reason:reason.value.trim()});
            await load();
        } catch (error) {
            if (!denied(error)) feedback.textContent = error.network ? '暂时无法确认提交结果，请刷新订单查看。' : error.message;
        } finally { submit.disabled = false; }
    };
    details.append(form);
    return details;
}

function orderRow(order,previous) {
    const row = el('article',null,'order-row');
    const meta = el('header',null,'order-meta');
    const shop = el('strong',order.shopName);
    shop.prepend(Gogo.icon('shop'));
    const stamp = el('time',order.createdAt.replace('T',' ').slice(0,16));
    const stateLabel = order.refundStatus === 'PENDING' ? '退款待审核' :
        order.dispute?.status === 'PENDING' ? '平台处理中' : orderFlow.labels[order.orderStatus];
    meta.append(shop,el('span','订单号 ' + order.orderId),stamp,el('strong',stateLabel,'order-state'));

    const items = el('div',null,'order-lines');
    for (const line of order.items) {
        const part = el('div',null,'order-line');
        const description = el('div');
        const note = line.nameSource === 'BACKFILL' ? ' · 名称由迁移时补录' : '';
        description.append(el('h3',line.productName),el('small',money.format(line.salePrice)+'　× '+line.quantity+note));
        part.append(Gogo.picture(line),description);
        items.append(part);
    }
    const amount = el('div',null,'order-amount');
    amount.append(el('small','共 '+order.quantity+' 件'),el('strong',money.format(order.orderAmount),'price'));
    const actions = el('div',null,'order-actions');
    const group = Gogo.link('/profile.html?groupId=' + order.groupId,'查看同组订单');
    const contact = Gogo.link('/messages.html?channel=MERCHANT&orderId=' + order.orderId,'联系商家','messages','action');
    const info = el('details',null,'order-info');
    const summary = el('summary','订单详情');
    info.append(summary);
    if (order.recipient) info.append(el('p','收货人　' + order.recipient + '　' + order.phone + '　' + order.location));
    const links = el('div',null,'order-extra');
    links.append(el('span','结算组 '+order.groupId));
    if (order.source === 'LEGACY') links.append(el('span','历史成交'));
    else if (orderId || !groupId) links.append(group);
    links.append(Gogo.link('/messages.html?channel=PLATFORM&orderId=' + order.orderId,'联系平台客服','headset'));
    info.append(links);
    if (orderId && order.payStatus === 'UNPAID') {
        group.textContent = '查看整组并付款';
        group.className = 'submit';
        actions.append(group);
    }
    actions.append(contact);
    const flow = orderFlow.details(order,false,load,info);
    flow.prepend(info);
    row.append(meta,items,amount,actions,flow);
    const shipped = order.returnRequest || ['SHIPPED','COMPLETED'].includes(order.orderStatus);
    if (!shipped && (order.refundStatus || ['LEGACY','TO_SHIP'].includes(order.orderStatus))) {
        const parent = order.refundStatus ? row : flow;
        parent.append(refundPanel(order));
    }
    if (shipped || order.refundStatus === 'REJECTED' || order.dispute)
        row.append(afterSale.customer(order, load));
    for (const cls of ['order-info','order-events']) {
        if (previous?.querySelector('.'+cls+'[open]')) row.querySelector('.'+cls).open = true;
    }
    return row;
}

function matches(order,status) {
    if (status === 'ALL') return true;
    if (status === 'AFTER') return Boolean(order.refundStatus || order.returnRequest || order.dispute || order.orderStatus === 'REFUNDED');
    if (status === 'COMPLETED') return ['COMPLETED','LEGACY'].includes(order.orderStatus);
    if (status === 'TO_SHIP' && (order.refundStatus === 'PENDING' || order.dispute?.status === 'PENDING')) return false;
    return order.orderStatus === status;
}

function showFilters() {
    const nav = $('order-states');
    for (const [id,label] of states) {
        let link = nav.querySelector('[data-state="'+id+'"]');
        if (!link) {
            const params = new URLSearchParams(filter);
            if (id !== 'ALL') params.set('state',id);
            link = Gogo.link('/profile.html'+(params.size ? '?'+params : ''),label);
            link.dataset.state = id;
            if (state === id) link.setAttribute('aria-current','page');
            nav.append(link);
        }
        const count = orders.filter(order=>matches(order,id)).length;
        let badge = link.querySelector('small');
        if (count && ['UNPAID','TO_SHIP','SHIPPED'].includes(id)) {
            if (!badge) { badge = el('small'); link.append(badge); }
            badge.textContent = String(count);
        } else badge?.remove();
    }
}

// 每个待付结算组只展示一个付款区。单笔查询无法知道整组金额，保留跳转整组的操作。
function showOrders(silent) {
    showFilters();
    const pending = new Map(), entries = [];
    for (const order of orders.filter(o=>matches(o,state))) {
        if (order.payStatus === 'UNPAID' && !orderId) {
            if (!pending.has(order.groupId)) {
                const payment = {key:'group-' + order.groupId, orders:[]};
                pending.set(order.groupId,payment);
                entries.push(payment);
            }
            pending.get(order.groupId).orders.push(order);
        }
        entries.push({key:'order-' + order.orderId,order});
    }
    if (!entries.length) entries.push({key:'empty'});
    return Gogo.reconcile(content,entries,entry=>entry.key,(entry,previous)=>{
        if (entry.orders) return orderFlow.payment(entry.orders,load,clockOffset,
            () => subscription?.request(['orders']));
        if (entry.order) return orderRow(entry.order,previous);
        const empty = el('div',null,'empty-orders');
        const filtered = filter || state !== 'ALL';
        empty.append(Gogo.icon('orders'),el('p',filtered ? '没有符合条件的订单' : '暂无订单'),
            Gogo.link(filtered ? '/profile.html' : '/shop.html',filtered ? '查看全部订单' : '去商城逛逛',null,'action'));
        return empty;
    },row=>silent && editing(row));
}

function editing(row) {
    return Boolean(row.querySelector('[data-busy],form button:disabled,form :focus')) ||
        [...row.querySelectorAll('textarea,input')].some(field=>field.value !== field.defaultValue);
}

async function readOrders() {
    const response = await fetch('/api/me/orders' + filter,{cache:'no-store',headers:Gogo.userHeaders(account.userId)})
        .catch(cause => { throw new Error('订单连接失败，请刷新重试。',{cause}); });
    if (!response.ok) throw Object.assign(new Error('订单读取失败，请核对订单号后重试。'),{status:response.status});
    const date = Date.parse(response.headers.get('Date'));
    const rows = await response.json();
    return {rows,offset:date ? date-Date.now() : 0};
}

function denied(error) {
    if (![401,403].includes(error.status)) return false;
    if (expired) return true;
    expired = true;
    ++version;
    subscription?.stop();
    book?.dispose();
    $('center').hidden = true;
    content.replaceChildren();
    Gogo.count();
    Gogo.storeAccount(null);
    Gogo.unread(0);
    $('message').textContent = '登录状态已变化，请重新登录。';
    $('sign-in').hidden = false;
    if (error.status === 401) location.replace(Gogo.login());
    return true;
}

async function sync(topics) {
    if (expired) return;
    const token = version;
    const all = topics.has('*');
    const profile = all || topics.has('profile');
    if (all || topics.has('cart')) Gogo.syncCart(account.userId);
    try {
        const [result,details] = await Promise.all([
            view === 'orders' && (all || topics.has('orders')) ? readOrders() : null,
            profile ? api('me/shop') : null
        ]);
        if (token !== version || document.hidden) return;
        let done = true;
        if (result) {
            orders = result.rows;
            clockOffset = result.offset;
            const expiring = orders.some(o=>o.payStatus === 'UNPAID' && o.deadlineMs &&
                Math.abs(o.deadlineMs-Date.now()-clockOffset)<15000);
            done = showOrders(true) && !expiring;
        }
        if (details && JSON.stringify(details) !== progress) {
            if (editing($('shop-progress'))) done = false;
            else showShop(details);
        }
        if (book && profile && await book.sync() === false) done = false;
        return done;
    } catch (error) {
        if (token === version) return denied(error);
    }
}

async function load() {
    // 旧订单操作可能在换号后才成功，不再用它的回执触发新会话的读取。
    if (expired) return;
    const token = ++version;
    $('retry-account').hidden = true;
    try {
        if (!account) {
            const target = legacyTarget();
            if (target) return location.replace(target);
            const profile = await customer(true);
            // 旧版 customer() 只返回编号，不能以此继续渲染资料或发起订单操作。
            if (!profile?.userId || typeof profile.loginName !== 'string') {
                throw new Error('个人中心资源版本不一致，请强制刷新页面后重试。');
            }
            account = profile;
            Gogo.bindUser(account.userId,status => denied({status}));
            Gogo.syncCart(account.userId);
        }
        const [data,result] = await Promise.all([api('me/shop'),view === 'orders' ? readOrders() : null]);
        if (token !== version) return;
        showShop(data);
        $('account').hidden = view !== 'account';
        $('order-panel').hidden = view !== 'orders';
        $('center').hidden = false;
        if (view === 'addresses' && !book) book = await addressBook(false,denied);
        if (result) {
            orders = result.rows;
            clockOffset = result.offset;
            showOrders(false);
        }
        $('message').textContent = '';
        subscription ??= Gogo.live('customer',sync);
    } catch (error) {
        if (token !== version || denied(error)) return;
        feedback(error);
        $('retry-account').hidden = false;
        if (filter) $('message').append('　',Gogo.link('/profile.html','查看全部订单',null,'back'));
    }
}
if (filter) {
    document.querySelector('.order-search input').value = orderId || '';
    $('order-filter').hidden = false;
    $('order-filter').append(orderId ? '订单号 '+orderId : '结算组 '+groupId,
        Gogo.link('/profile.html','全部订单','close'));
}
$('retry-account').onclick = load;
window.addEventListener('pagehide',()=>{
    ++version;
    subscription?.stop();
    $('center').hidden = true;
});
load();
