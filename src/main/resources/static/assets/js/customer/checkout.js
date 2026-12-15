import {$, el, api, customer, feedback} from '../common/request.js';
import {photo, groupByShop, money, unit, sum, cents} from '../common/shopping.js';
import {addressBook} from './addresses.js';

const params = new URLSearchParams(location.search);
const cart = params.has('cart');
const id = params.get('productId');
let user, storageKey, pending, selectedAddress, items, busy = false;

function render() {
    const shops = groupByShop(items);
    $('items').replaceChildren();
    for (const products of shops.values()) {
        const store = el('section', null, 'store');
        store.append(el('h3', products[0].shopName));
        for (const p of products) {
            const row = el('article', null, 'confirm-row');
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
                    $('submit').disabled = !input.validity.valid;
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
    selectedAddress = await addressBook(true);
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

function complete(result) {
    sessionStorage.removeItem(storageKey);
    pending = null;
    $('book').hidden = $('confirm').hidden = $('pending').hidden = true;
    $('message').textContent = '';
    const first = result.orders[0];
    const status = {UNPAID:'订单已提交，等待付款', PAID:'已付款', CANCELLED:'订单已取消',
        EXPIRED:'订单已超时关闭', LEGACY:'历史订单'};
    $('result-title').textContent = status[first.payStatus] ?? '订单已提交';
    $('pay-group').hidden = first.payStatus !== 'UNPAID';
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
    if (busy) return;
    busy = true;
    $('leave').hidden = true;
    $('book').inert = $('confirm').inert = $('pending').inert = true;
    try {
        if (!pending) {
            const address = selectedAddress();
            const lines = items.map(p => ({productId:p.productId,quantity:p.quantity,confirmedPrice:p.unitPrice}));
            const payload = {requestId:crypto.randomUUID(),expectedUserId:user,addressId:address.addressId,
                revision:address.revision,...(cart ? {items:lines} : lines[0])};
            sessionStorage.setItem(storageKey, JSON.stringify(payload));
            pending = payload;
        }
        const result = lookup ? await api('checkouts/' + pending.requestId)
                              : await api(cart ? 'checkouts' : 'orders','POST',pending);
        complete(result.orders ? result : {groupId:result.groupId,orders:[result]});
    } catch (error) {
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
            waiting([401,403].includes(error.status) ? error.message : '未收到下单结果，请先查询，避免重复购买。');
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
    user = await customer(cart ? 'next=cart' : 'buy=' + id);
    storageKey = 'shopping.pending.' + user + '.' + (cart ? 'cart' : id);
    pending = JSON.parse(sessionStorage.getItem(storageKey));
    if (pending) return waiting('上次购买尚未确认，请先查询订单。');
    await prepare();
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
