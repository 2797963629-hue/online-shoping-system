const content = document.getElementById('account-content');
const viewingOrders = document.body.dataset.page === 'orders';
const money = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY'});
let generation = 0;

function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

function errorMessage(status) {
    return status === 404 ? '账户接口尚未加载。请重新启动更新后的 Spring Boot 项目，再刷新页面。'
                          : '暂时无法连接账户服务，请稍后重试。';
}

function showAuthForm(registering = false, loginName = '') {
    const form = document.getElementById('login-template').content.firstElementChild.cloneNode(true);
    content.replaceChildren(form);
    const button = form.querySelector('button[type="submit"]');
    const feedback = form.querySelector('.feedback');
    const password = form.elements.password;
    form.elements.loginName.value = loginName;
    if (registering) {
        form.querySelector('h2').textContent = '注册顾客账号';
        button.textContent = '注册并登录';
        password.autocomplete = 'new-password';
        password.minLength = 8;
        password.maxLength = 1024;
        password.placeholder = '至少 8 位';
        const label = el('label', '确认密码');
        const confirmation = el('input');
        confirmation.name = 'confirmation';
        confirmation.type = 'password';
        confirmation.autocomplete = 'new-password';
        confirmation.required = true;
        label.append(confirmation);
        feedback.before(label);
    }
    const toggle = el('button', registering ? '已有账号，去登录' : '注册顾客账号', 'auth-switch');
    toggle.type = 'button';
    toggle.onclick = () => {
        showAuthForm(!registering, form.elements.loginName.value);
        content.querySelector('input').focus();
    };
    button.after(toggle);
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (button.disabled) return;
        button.disabled = toggle.disabled = true;
        feedback.hidden = true;
        const fields = new FormData(form);
        try {
            if (registering && fields.get('password') !== fields.get('confirmation'))
                throw new Error('两次输入的密码不一致。');
            const response = await fetch(registering ? '/api/accounts' : '/api/session', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({loginName: fields.get('loginName'), password: fields.get('password')})
            });
            if (registering && response.status === 409) throw new Error('登录名已被使用，请换一个或使用已有账号登录。');
            if (registering && response.status === 400) throw new Error('请检查登录名和密码。登录名须为 1 至 64 位可显示字符，密码须为 8 至 1024 位且不能全为空白。');
            if (!response.ok) throw new Error(response.status === 401 ? '登录名或密码不正确。' : errorMessage(response.status));
            form.reset();
            await load();
        } catch (error) {
            if (registering && error instanceof TypeError)
                feedback.textContent = '未收到注册结果。网络恢复后，可先用刚填写的账号登录。';
            else feedback.textContent = error instanceof TypeError ? errorMessage(0) : error.message;
            feedback.hidden = false;
        } finally {
            button.disabled = toggle.disabled = false;
        }
    });
}

async function signOut(button) {
    button.disabled = true;
    try {
        const response = await fetch('/api/session', {method: 'DELETE'});
        if (!response.ok) throw new Error();
        await load();
    } catch {
        const message = content.querySelector('.feedback') || el('p', '', 'feedback');
        message.textContent = '退出失败，请重试。';
        content.append(message);
        button.disabled = false;
    }
}

function accountInfo(account) {
    const params = new URLSearchParams(location.search);
    const buy = params.get('buy');
    if (account.roleCode === 'customer') {
        if (/^\d+$/.test(params.get('add') || '')) return location.replace('/shop.html?detail=' + params.get('add'));
        if (['cart','addresses'].includes(params.get('next'))) return location.replace('/' + params.get('next') + '.html');
    }
    if (account.roleCode === 'customer' && /^\d+$/.test(buy || '')) {
        location.replace('/checkout.html?productId=' + buy);
        return;
    }
    const panel = el('section', undefined, 'profile-panel');
    panel.append(el('h2', '账户资料'));
    const fields = el('dl', undefined, 'profile-fields');
    for (const [label, value] of [['登录名', account.loginName], ['用户编号', account.userId],
            ['账户角色', account.roleCode === 'admin' ? '管理员' : '顾客']]) {
        fields.append(el('dt', label), el('dd', value));
    }
    const actions = el('div', undefined, 'profile-actions');
    const link = el('a', '查看我的订单');
    link.href = '/orders.html';
    if (account.roleCode === 'admin') {
        link.textContent = '进入平台后台';
        link.href = '/admin.html';
    }
    const button = el('button', '退出登录', 'action');
    button.onclick = () => signOut(button);
    actions.append(link);
    if (account.roleCode === 'customer') {
        const address = el('a', '收货地址');
        address.href = '/addresses.html';
        actions.append(address);
    }
    actions.append(button);
    panel.append(fields, actions);
    content.replaceChildren(panel);
    if (account.roleCode === 'customer') showShop(panel);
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
            const response = await fetch('/api/me/orders/' + order.orderId + '/refund', {
                method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({requestId,reason:reason.value.trim()})
            });
            if (response.status === 401) { await load(); return; }
            if (!response.ok) {
                const problem = await response.json().catch(() => ({}));
                throw new Error(problem.detail || '退款申请未完成，请刷新订单查看。');
            }
            await load();
        } catch (error) {
            feedback.textContent = error instanceof TypeError ? '暂时无法确认提交结果，请刷新订单查看。' : error.message;
        } finally { submit.disabled = false; }
    };
    details.append(form);
    return details;
}

function showOrders(orders, singleOrder, clockOffset) {
    if (!orders.length) {
        const panel = el('div', undefined, 'notice');
        const link = el('a', '浏览商品', 'action');
        link.href = '/shop.html';
        panel.append(el('p', '暂无订单'), link);
        content.replaceChildren(panel);
        return;
    }
    const list = el('div');
    const pending = new Map();
    for (const order of orders) {
        if (order.payStatus !== 'UNPAID') continue;
        if (!pending.has(order.groupId)) pending.set(order.groupId, []);
        pending.get(order.groupId).push(order);
    }
    for (const order of orders) {
        if (pending.has(order.groupId) && !singleOrder) {
            list.append(orderFlow.payment(pending.get(order.groupId), load, clockOffset));
            pending.delete(order.groupId);
        }
        const row = el('article', undefined, 'order-row');
        const meta = el('div', undefined, 'order-meta');
        meta.append(el('strong', order.shopName), el('span', '订单号 ' + order.orderId), el('time', order.createdAt.replace('T', ' ').slice(0, 19)));
        const item = el('div');
        const group = el('a', '结算组 ' + order.groupId + (order.source === 'LEGACY' ? ' · 历史成交' : ' · 查看同组订单'));
        group.href = '/orders.html?groupId=' + order.groupId;
        if (singleOrder && order.payStatus === 'UNPAID') group.textContent = '查看整组并付款';
        meta.append(group);
        for (const line of order.items) {
            item.append(el('h2', line.productName), el('p', '成交单价 ' + money.format(line.salePrice) + ' × ' +
                line.quantity + ' 件' + (line.nameSource === 'BACKFILL' ? ' · 名称由迁移时补录' : '')));
        }
        if (order.recipient) item.append(el('p', '收货人 ' + order.recipient + '　' + order.phone + '　' + order.location));
        const amount = el('div', undefined, 'order-amount');
        amount.append(el('span', '订单金额'), el('strong', money.format(order.orderAmount), 'price'));
        amount.append(el('strong', orderFlow.labels[order.orderStatus], 'order-state'));
        row.append(meta, item, amount, orderFlow.details(order, false, load));
        const shipped = order.returnRequest || ['SHIPPED','COMPLETED'].includes(order.orderStatus);
        if (!shipped && (order.refundStatus || ['LEGACY','TO_SHIP'].includes(order.orderStatus)))
            row.append(refundPanel(order));
        if (shipped || order.refundStatus === 'REJECTED' || order.dispute)
            row.append(afterSale.customer(order, load));
        list.append(row);
    }
    content.replaceChildren(el('p', '共 ' + orders.length + ' 笔订单'), list);
}

async function load() {
    const request = ++generation;
    content.replaceChildren(el('p', '正在读取…'));
    try {
        const params = new URLSearchParams(location.search);
        const orderId = params.get('orderId'), groupId = params.get('groupId');
        const filter = orderId ? '?orderId=' + encodeURIComponent(orderId) :
            groupId ? '?groupId=' + encodeURIComponent(groupId) : '';
        const response = await fetch(viewingOrders ? '/api/me/orders' + filter : '/api/me', {cache:'no-store'});
        if (request !== generation) return;
        if (response.status === 401) { showAuthForm(); return; }
        if (!response.ok) throw new Error(errorMessage(response.status));
        const data = await response.json();
        if (request !== generation) return;
        if (viewingOrders) {
            const serverTime = Date.parse(response.headers.get('Date'));
            showOrders(data, Boolean(orderId), serverTime ? serverTime - Date.now() : 0);
            const search = document.getElementById('order-filter').content.cloneNode(true);
            search.querySelector('input').value = orderId || '';
            if (orderId && !data.length) content.querySelector('p').textContent = '没有找到这笔订单。';
            if (groupId && !orderId) content.querySelector('p').textContent =
                '结算组 ' + groupId + '，共 ' + data.length + ' 笔订单';
            content.prepend(search);
        } else accountInfo(data);
    } catch (error) {
        if (request !== generation) return;
        const retry = el('button', '重试', 'action');
        retry.onclick = load;
        content.replaceChildren(el('p', error instanceof TypeError ? errorMessage(0) : error.message), retry);
    }
}
window.addEventListener('pageshow', load);
window.addEventListener('pagehide', () => { generation++; content.replaceChildren(); });

async function showShop(panel) {
    const area = el('section', undefined, 'shop-progress');
    panel.append(area);
    try {
        const response = await fetch('/api/me/shop', {cache:'no-store'});
        if (!response.ok) throw new Error();
        const {shop, application} = await response.json();
        if (shop) {
            panel.querySelector('.profile-fields dd:last-child').textContent = '顾客、商家';
            const link = el('a', '进入商家工作台', 'action');
            link.href = '/merchant.html';
            area.append(el('h2', shop.shopName), el('p', shop.enabled ? '商家身份已开通' : '店铺已暂停营业'), link);
            return;
        }
        if (application?.status === 'PENDING') {
            const refresh = el('button', '刷新进度', 'action');
            refresh.onclick = load;
            area.append(el('h2', '入驻待审核'), el('p', application.shopName), refresh);
            return;
        }
        const details = el('details');
        details.append(el('summary', application ? '修改资料并重新申请' : '申请开店'));
        const form = document.getElementById('application-form').content.firstElementChild.cloneNode(true);
        if (application) {
            area.append(el('p', '申请已拒绝，原因：' + application.rejectionReason));
            form.elements.shopName.value = application.shopName;
            form.elements.introduction.value = application.introduction;
        }
        const requestId = crypto.randomUUID();
        form.onsubmit = async event => {
            event.preventDefault();
            const button = form.querySelector('button');
            if (button.disabled) return;
            button.disabled = true;
            try {
                const result = await fetch('/api/me/shop-applications', {
                    method:'POST', headers:{'Content-Type':'application/json'},
                    body:JSON.stringify({...Object.fromEntries(new FormData(form)), requestId})
                });
                if (result.status === 401) { await load(); return; }
                if (!result.ok) {
                    const error = await result.json().catch(() => ({}));
                    throw new Error(error.detail || '提交失败，请刷新查看进度。');
                }
                await load();
            } catch (error) {
                form.querySelector('.feedback').textContent = error instanceof TypeError ? '未收到结果，请刷新查看进度。' : error.message;
            } finally { button.disabled = false; }
        };
        details.append(form);
        area.append(details);
    } catch {
        area.textContent = '暂时无法读取开店进度，请刷新重试。';
    }
}
