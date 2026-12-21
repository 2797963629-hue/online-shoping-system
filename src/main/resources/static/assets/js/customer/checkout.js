import {$, el, api, customer, feedback} from '../common/request.js?v=202612211602';
import {photo, groupByShop, money, unit, sum, cents} from '../common/shopping.js?v=202612211602';
import {addressBook} from './addresses.js?v=202612211602';

const params = new URLSearchParams(location.search);
const cart = params.has('cart');
const id = params.get('productId');
let user, storageKey, pending, book, items, busy = false;
let confirmedGroup, blocked = false, stockVersion = 0, stockReads = 0, appliedStock = 0;
let updates, expired = false;

function expire(error) {
    expired = true;
    ++stockVersion;
    updates?.stop();
    book?.dispose();
    Gogo.count();
    Gogo.storeAccount(null);
    // 仅清理本页内容，保留原账号独立的待确认请求号，便于重新登录后核对。
    $('book').hidden = $('confirm').hidden = $('success').hidden = $('pending').hidden = true;
    $('address-form').reset();
    for (const id of ['address-list','items','chosen','total','pending-info','receipt','result-title'])
        $(id).replaceChildren();
    $('pay-group').removeAttribute('href');
    $('sign-in').hidden = false;
    feedback(error);
}

function render() {
    const shops = groupByShop(items);
    $('items').replaceChildren();
    for (const products of shops.values()) {
        const store = el('section', null, 'store');
        store.append(el('h3', products[0].shopName));
        for (const p of products) {
            const row = el('article', null, 'confirm-row');
            row.dataset.productId = p.productId;
            const detail = el('div',null,'item-text');
            detail.append(el('h3',p.productName),el('span','单价 ' + unit(p) + '　库存 ' + p.stockQty + ' 件','muted'));
            row.append(photo(p),detail);
            if (cart) row.append(el('span','× ' + p.quantity));
            else {
                const input = el('input');
                input.id = 'quantity';
                input.type = 'number';
                input.required = true;
                input.min = 1;
                input.max = p.stockQty;
                input.value = p.quantity;
                input.setAttribute('aria-label','购买数量');
                input.oninput = () => {
                    $('submit').disabled = blocked || !input.validity.valid;
                    if (!blocked) $('stock-status').textContent = '';
                    if (!input.validity.valid) {
                        $('total').textContent = '—';
                        row.querySelector('.line-total').textContent = '—';
                        return;
                    }
                    p.quantity = Number(input.value);
                    row.querySelector('.line-total').textContent = $('total').textContent = money(cents(p));
                };
                row.append(input);
            }
            row.append(el('strong',money(cents(p)),'line-total'));
            store.append(row);
        }
        if (cart) store.append(el('p','店铺小计　' + money(sum(products)),'subtotal'));
        $('items').append(store);
    }
    $('chosen').textContent = shops.size + ' 家店铺，生成 ' + shops.size + ' 笔订单';
    $('total').textContent = money(sum(items));
    $('confirm').hidden = false;
}

// 只刷新库存，不能把新价格、其他标签页的购物车数量悄悄写进已经核对的订单。
async function checkStock() {
    if (busy || pending || $('confirm').hidden) return;
    const version = stockVersion, request = ++stockReads;
    const fresh = cart ? await api('me/cart') :
        await api('/products/' + id).then(p => [p]).catch(error => {
            if (error.status !== 404) throw error;
            return [];
        });
    if (version !== stockVersion || request < appliedStock || busy || pending || $('confirm').hidden) return;
    appliedStock = request;
    if (cart) Gogo.count(fresh);
    const products = new Map(fresh.map(p => [p.productId,p]));
    blocked = false;
    for (const item of items) {
        const p = products.get(item.productId);
        const row = $('items').querySelector('[data-product-id="' + item.productId + '"]');
        const available = p && p.available !== false;
        const stock = available ? p.stockQty : 0;
        if (!available || p.unitPrice !== item.unitPrice ||
                (cart && (p.quantity !== item.quantity || stock < item.quantity))) blocked = true;
        const input = row.querySelector('input');
        if (input) input.max = stock;
        const status = available ? '库存 ' + stock + ' 件' : '暂不可购买';
        row.querySelector('.muted').textContent = '单价 ' + unit(item) + '　' + status;
    }
    const invalid = $('quantity') && !$('quantity').validity.valid;
    $('submit').disabled = blocked || Boolean(invalid);
    $('stock-status').textContent = blocked ? '商品、价格或购物车已变化，请返回重新核对。' :
        invalid ? '请按最新库存调整购买数量。' : '';
}

async function syncCheckout(topics) {
    if (busy) {
        if (topics.has('*')) await api('me/cart');
        return false;
    }
    if ((topics.has('*') || topics.has('cart')) && (!cart || pending || confirmedGroup)) {
        const latest = await api('me/cart');
        if (expired) return;
        Gogo.count(latest);
    }
    if (confirmedGroup) {
        if (!topics.has('*') && !topics.has('orders')) return;
        const orders = await api('me/orders?groupId=' + confirmedGroup);
        if (!expired && orders.length) showPayment(orders[0].payStatus);
    } else if (!pending && !$('confirm').hidden) {
        if (topics.has('*') || topics.has('catalog') || (cart && topics.has('cart'))) await checkStock();
        if (topics.has('profile') || topics.has('*')) return book.sync();
    }
}

async function prepare() {
    if (cart) {
        const ids = new Set(params.get('cart').split(',').map(Number));
        items = (await api('me/cart')).filter(p => ids.has(p.productId));
        if (items.length !== ids.size || items.some(p => !p.available || p.stockQty < p.quantity))
            throw new Error('购物车已变更或库存不足，请返回购物车重新选择。');
    } else {
        const product = await api('/products/' + id);
        if (!product.stockQty) throw new Error('此商品暂时缺货。');
        items = [{...product, quantity:1}];
    }
    book = await addressBook(true,expire);
    render();
}

function waiting(message) {
    $('book').hidden = $('confirm').hidden = true;
    $('pending').hidden = false;
    $('message').textContent = message;
    const lines = cart ? pending.items : [pending];
    $('pending-info').textContent = '原请求 ' + lines.map(p => '商品 ' + p.productId + ' × ' + p.quantity +
        '（单价 ¥' + Number(p.confirmedPrice).toFixed(2) + '）').join('，') +
        '。查询不会下单。重新提交会沿用原请求号，若上次已提交，将返回原订单。';
}

function showPayment(payStatus) {
    const status = {UNPAID:'订单已提交，等待付款', PAID:'已付款', CANCELLED:'订单已取消',
        EXPIRED:'订单已超时关闭', LEGACY:'历史订单'};
    $('result-title').textContent = status[payStatus] ?? '订单已提交';
    $('pay-group').hidden = payStatus !== 'UNPAID';
}

function complete(result) {
    if (cart) Gogo.syncCart(user);
    sessionStorage.removeItem(storageKey);
    pending = null;
    $('book').hidden = $('confirm').hidden = $('pending').hidden = true;
    $('message').textContent = '';
    confirmedGroup = result.groupId;
    showPayment(result.orders[0].payStatus);
    $('pay-group').href = '/orders.html?groupId=' + result.groupId;
    const amount = result.totalAmount ?? result.orders[0].orderAmount;
    $('receipt').replaceChildren(el('p','结算组 ' + result.groupId + '　共 ' + result.orders.length + ' 笔订单　合计 ' +
        Number(amount).toLocaleString('zh-CN',{style:'currency',currency:'CNY'})));
    for (const order of result.orders) {
        const link = el('a',(order.shopName ? order.shopName + '　' : '') + '订单号 ' + order.orderId + '　' +
            Number(order.orderAmount).toLocaleString('zh-CN',{style:'currency',currency:'CNY'}), 'back');
        link.href = '/orders.html?orderId=' + order.orderId;
        const row = el('p');
        row.append(link);
        $('receipt').append(row);
    }
    $('success').hidden = false;
}

async function submit(lookup) {
    if (busy || expired) return;
    ++stockVersion;
    busy = true;
    $('leave').hidden = true;
    $('book').inert = $('confirm').inert = $('pending').inert = true;
    try {
        if (!pending) {
            const address = book.selection();
            const lines = items.map(p => ({productId:p.productId,quantity:p.quantity,confirmedPrice:p.unitPrice}));
            const payload = {requestId:crypto.randomUUID(),expectedUserId:user,addressId:address.addressId,
                revision:address.revision,...(cart ? {items:lines} : lines[0])};
            sessionStorage.setItem(storageKey, JSON.stringify(payload));
            pending = payload;
        }
        const result = lookup ? await api('checkouts/' + pending.requestId)
                              : await api(cart ? 'checkouts' : 'orders','POST',pending);
        if (expired) return;
        complete(result.orders ? result : {groupId:result.groupId,orders:[result]});
    } catch (error) {
        if (expired) return;
        if ([401,403].includes(error.status)) return expire(error);
        if (!pending) { feedback(error); return; }
        if (!lookup && [400,409].includes(error.status)) {
            sessionStorage.removeItem(storageKey);
            pending = null;
            $('book').hidden = $('confirm').hidden = $('pending').hidden = true;
            $('message').textContent = error.message;
            const refresh = el('button','重新核对','plain');
            refresh.onclick = () => {
                if (params.get('cart') === 'pending') location.replace('/cart.html');
                else location.reload();
            };
            $('message').append(refresh);
        } else if (lookup && error.status === 404) {
            waiting('暂未查到订单，可能仍在处理中。可稍后再查，或重新提交购买。');
            $('leave').hidden = false;
        } else {
            waiting('未收到下单结果，请先查询，避免重复购买。');
        }
    } finally {
        busy = false;
        $('book').inert = $('confirm').inert = $('pending').inert = false;
        $('message').scrollIntoView({block:'nearest'});
    }
}

async function load() {
    $('return-cart').hidden = !cart;
    if (!cart && !/^\d+$/.test(id || '')) throw new Error('请从商品详情选择要购买的商品。');
    user = await customer();
    storageKey = 'shopping.pending.' + user + '.' + (cart ? 'cart' : id);
    pending = JSON.parse(sessionStorage.getItem(storageKey));
    if (pending) waiting('上次购买尚未确认，请先查询订单。');
    else await prepare();
    updates = Gogo.live('storefront',async topics => {
        try { return await syncCheckout(topics); }
        catch (error) {
            if (![401,403].includes(error.status)) throw error;
            expire(error);
        }
    },{userId:user});
}

$('submit').onclick = () => submit(false);
$('lookup').onclick = () => submit(true);
$('retry').onclick = () => submit(false);
$('leave').onclick = () => {
    if (!confirm('这只会清除本页的重试记录，无法撤回已发出的请求。再次购买前请先到“我的订单”核对是否已下单。')) return;
    sessionStorage.removeItem(storageKey);
    location.replace('/orders.html');
};
load().catch(error => feedback(error.status === 404 ? new Error('此商品已下架或不存在。') : error));
