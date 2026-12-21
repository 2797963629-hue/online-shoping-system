import {$, el, api, customer, feedback} from '../common/request.js?v=202612211601';
import {photo, groupByShop, money, unit, sum, cents} from '../common/shopping.js?v=202612211601';

let items = [], busy = false, revision = 0;
let cartStream, expired = false, recovering = false, reads = 0, applied = 0;
const emptyMessage = '购物车是空的，去商品目录挑选喜欢的商品吧。';
const selected = new Set();
const orderable = p => p.available && p.quantity <= p.stockQty;
const selectedItems = () => items.filter(p => selected.has(p.productId) && orderable(p));

function expire(error) {
    expired = true;
    ++revision;
    cartStream?.stop();
    items = [];
    selected.clear();
    $('items').replaceChildren();
    $('basket').hidden = true;
    Gogo.count();
    Gogo.storeAccount(null);
    update();
    feedback(error);
    $('sign-in').hidden = false;
}

function update() {
    const chosen = selectedItems();
    const count = items.filter(orderable).length;
    $('count').textContent = '共 ' + items.length + ' 种商品';
    $('chosen').textContent = '已选 ' + chosen.reduce((n,p) => n+p.quantity,0) + ' 件';
    $('total').textContent = money(sum(chosen));
    $('all').checked = count > 0 && count === chosen.length;
    $('all').indeterminate = chosen.length > 0 && chosen.length < count;
    $('all').disabled = count === 0;
    $('pay').disabled = busy || !chosen.length;
}

async function change(p, quantity) {
    if (busy || expired) return;
    ++revision;
    busy = true;
    $('basket').inert = true;
    try {
        const path = 'me/cart/' + p.productId;
        if (quantity === 0) await api(path + '?quantity=' + p.quantity, 'DELETE');
        else await api(path,'PUT',{quantity, previous:p.quantity});
        if (expired) return;
        $('message').textContent = '';
        await load();
    } catch (error) {
        if (expired) return;
        if ([401,403].includes(error.status)) return expire(error);
        feedback(error);
        try { await load(); } catch (reloadError) {
            if ([401,403].includes(reloadError.status)) expire(reloadError);
            else if (!expired) {
                ++revision;
                recovering = $('basket').hidden = true;
                // 未收到修改结果时只重读服务端快照，绝不重新发送数量调整。
                cartStream?.request(['cart']);
            }
        }
    } finally {
        busy = false;
        $('basket').inert = false;
        update();
    }
}

function row(p) {
    const node = el('article', null, 'basket-row');
    const check = el('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', '选择' + p.productName);
    check.disabled = !orderable(p);
    check.checked = !check.disabled && selected.has(p.productId);
    check.onchange = () => {
        if (check.checked) selected.add(p.productId);
        else selected.delete(p.productId);
        update();
    };
    const info = el('div', null, 'item-text');
    const stock = !p.available ? '暂不可购买' : p.stockQty < p.quantity ? '库存不足，剩余 ' + p.stockQty + ' 件' : '库存 ' + p.stockQty + ' 件';
    info.append(el('h3', p.productName), el('span', unit(p) + '　' + stock, check.disabled ? 'feedback' : 'muted'));
    const step = el('div', null, 'step');
    const minus = el('button','−'), plus = el('button','+'), number = el('input');
    number.type = 'number';
    number.min = 1;
    number.max = 9999;
    number.value = p.quantity;
    number.required = true;
    number.setAttribute('aria-label', p.productName + '数量');
    minus.setAttribute('aria-label','减少一件');
    plus.setAttribute('aria-label','增加一件');
    minus.disabled = p.quantity === 1;
    plus.disabled = p.quantity >= Math.min(p.stockQty,9999);
    minus.onclick = () => change(p,p.quantity-1);
    plus.onclick = () => change(p,p.quantity+1);
    number.onchange = () => {
        if (!number.reportValidity()) number.value = p.quantity;
        if (Number(number.value) !== p.quantity) change(p,Number(number.value));
    };
    number.onkeydown = event => { if (event.key === 'Enter') number.blur(); };
    step.append(minus,number,plus);
    const remove = el('button','移除','plain');
    remove.onclick = () => change(p,0);
    node.append(check,photo(p),info,step,el('strong',money(cents(p)),'line-total'),remove);
    return node;
}

async function load(silent = false) {
    // 新请求尚未返回时可以应用先到的结果。只有新操作或已落地的新快照能使它失效。
    const version = revision, request = ++reads;
    const latest = await api('me/cart');
    if (version !== revision || request < applied) return;
    // 输入时仍校验身份，只暂停重绘。
    const unchanged = silent && !recovering && JSON.stringify(latest) === JSON.stringify(items);
    if (silent && !unchanged && (busy || $('basket').inert ||
            (!recovering && document.activeElement?.matches('.step input'))))
        return false;
    applied = request;
    if (unchanged) return;
    items = latest;
    const valid = new Set(items.filter(orderable).map(p => p.productId));
    for (const id of selected) if (!valid.has(id)) selected.delete(id);
    Gogo.count(items);
    $('basket').hidden = !items.length;
    if (!items.length) $('message').textContent = emptyMessage;
    else if ($('message').textContent === emptyMessage) $('message').textContent = '';
    // 隐藏前输入的数量可能并未保存，快照相同也应重新创建数量输入框。
    if (recovering && items.length) $('message').textContent = '购物车已重新同步，请核对商品数量。';
    if (!silent || recovering) $('items').replaceChildren();
    recovering = false;
    Gogo.reconcile($('items'),[...groupByShop(items).values()],group => group[0].shopId,products => {
        const section = el('section',null,'store');
        section.append(el('h2',products[0].shopName), ...products.map(row));
        return section;
    });
    update();
}

$('all').onchange = () => {
    selected.clear();
    if ($('all').checked) for (const p of items.filter(orderable)) selected.add(p.productId);
    document.querySelectorAll('.basket-row input[type=checkbox]').forEach(box => {
        box.checked = !box.disabled && $('all').checked;
    });
    update();
};

$('pay').onclick = () => {
    if (busy) return;
    const ids = selectedItems().map(p => p.productId);
    if (ids.length > 100) return feedback(new Error('一次最多结算 100 种商品。'));
    if (ids.length) location.href = '/checkout.html?cart=' + ids.join(',');
};

customer().then(async user => {
    await load();
    const pending = sessionStorage.getItem('shopping.pending.' + user + '.cart');
    if (pending) {
        $('message').textContent = '上次购物车结算尚未确认。';
        const resume = el('a', '查看上次结算', 'back');
        resume.href = '/checkout.html?cart=pending';
        $('message').append(resume);
        $('basket').inert = true;
    }
    cartStream = Gogo.live('storefront',async topics => {
        if (!topics.has('cart') && !topics.has('catalog') && !topics.has('*')) return;
        try {
            if (pending) {
                if (topics.has('*') || topics.has('cart')) await api('me/cart');
                return;
            }
            return await load(true);
        }
        catch (error) {
            if (![401,403].includes(error.status)) throw error;
            expire(error);
        }
    },{userId:user});
}).catch(feedback);
