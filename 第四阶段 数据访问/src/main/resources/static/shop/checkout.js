const $ = id => document.getElementById(id);
const id = new URLSearchParams(location.search).get('productId');
const form = $('checkout');
const qty = $('quantity');
const button = form.querySelector('button');
let price, storageKey, userId, pending, busy = false;
const money = value => Number(value).toLocaleString('zh-CN', {style:'currency', currency:'CNY'});

function total() {
    const cents = BigInt(Math.round(Number(price) * 100));
    const count = Number(qty.value);
    if (!Number.isInteger(count) || count <= 0 || count > 2147483647) {
        $('total').textContent = '—';
        return;
    }
    const amount = cents * BigInt(count);
    $('total').textContent = '¥' + (amount / 100n).toLocaleString('zh-CN') + '.' + String(amount % 100n).padStart(2, '0');
}
qty.oninput = total;

function loginLink() {
    form.hidden = true;
    $('sign-in').href = '/profile.html?buy=' + encodeURIComponent(id);
    $('sign-in').hidden = false;
    $('message').textContent = '请先登录顾客账户。';
}

function showResubmit() {
    qty.readOnly = true;
    button.disabled = false;
    button.textContent = '重新提交购买';
    $('message').textContent = '暂未收到成交结果。重新提交后，若上次已成交，将显示原订单；若尚未成交，将按当前页面的数量和确认单价尝试下单。';
}

async function displayOffer(feedback = '') {
    const response = await fetch('/products/' + id, {cache:'no-store'});
    if (!response.ok && !(pending && response.status === 404)) {
        form.hidden = true;
        if (response.status !== 404) throw new Error();
        $('message').textContent = '商品已下架或不存在。';
        return;
    }
    const item = response.ok ? await response.json() : null;
    price = pending ? pending.confirmedPrice : item.unitPrice;
    $('product-name').textContent = item ? item.shopName + ' · ' + item.productName : '商品 ' + id;
    $('offer').textContent = '确认单价 ' + money(price) + (item ? '　当前库存 ' + item.stockQty + ' 件' : '');
    qty.value = pending?.quantity ?? qty.value;
    qty.max = pending ? pending.quantity : item.stockQty;
    if (pending) {
        showResubmit();
    } else {
        qty.readOnly = false;
        button.disabled = item.stockQty === 0;
        button.textContent = '确认购买';
        $('message').textContent = feedback || (item.stockQty ? '' : '此商品暂时缺货。');
    }
    form.hidden = false;
    total();
}

async function loadCheckout() {
    try {
        if (!/^\d+$/.test(id || '')) { $('message').textContent = '请从商品详情选择要购买的商品。'; return; }
        const response = await fetch('/api/me', {cache:'no-store'});
        if (response.status === 401) { loginLink(); return; }
        if (!response.ok) throw new Error();
        const user = await response.json();
        if (user.roleCode !== 'customer') { $('message').textContent = '请使用顾客账户购买商品。'; return; }
        userId = user.userId;
        storageKey = 'shopping.pending.' + userId + '.' + id;
        pending = JSON.parse(sessionStorage.getItem(storageKey));
        await displayOffer();
    } catch { $('message').textContent = '购买信息读取失败，请刷新重试。'; }
}

form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    busy = button.disabled = true;
    try {
        if (!pending) {
            pending = {productId:Number(id), quantity:Number(qty.value), confirmedPrice:price,
                requestId:crypto.randomUUID(), expectedUserId:userId};
            sessionStorage.setItem(storageKey, JSON.stringify(pending));
        }
        qty.readOnly = true;
        const response = await fetch('/api/orders', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(pending)});
        if (response.status === 401) { loginLink(); return; }
        if (response.status === 403) { form.hidden = true; $('message').textContent = '当前账户无法提交这笔购买，请重新登录并打开购买页。'; return; }
        if ([400,409].includes(response.status)) {
            const error = await response.json();
            pending = null;
            sessionStorage.removeItem(storageKey);
            form.hidden = true;
            await displayOffer(error.detail || '请核对商品后重新确认。');
            return;
        }
        if (!response.ok) throw new Error();
        const order = await response.json();
        pending = null;
        sessionStorage.removeItem(storageKey);
        form.hidden = true;
        $('message').textContent = '购买成功，订单号 ' + order.orderId + '，成交金额 ' + $('total').textContent + '。';
        $('orders-link').hidden = false;
    } catch {
        if (pending) showResubmit();
        else $('message').textContent = '最新商品信息读取失败，请刷新页面。';
    } finally { busy = false; }
};
loadCheckout();
