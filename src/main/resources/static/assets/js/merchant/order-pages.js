// 游标只属于当前筛选下的一页，原样交给服务端。单号精查沿用原接口。
function createOrderPages(request, drawRow) {
    const get = id => document.getElementById(id);
    const form = get('sales-filter');
    const list = get('sale-list');
    const info = get('sales-info');
    const changes = get('sales-changes');
    const prev = get('sales-prev'), next = get('sales-next'), latest = get('sales-latest');
    const retry = get('sales-retry');
    const drafts = new Map();
    let active = false, orderId = '', ready = false;
    let cursors = [null], nextCursor = null, count = 0;
    let generation = 0, loading = false, updated = false;

    function path(cursor) {
        if (orderId) return 'orders?orderId=' + encodeURIComponent(orderId);
        const query = new URLSearchParams({limit:'20'});
        if (ready) query.set('state','TO_SHIP');
        if (cursor) query.set('cursor',cursor);
        return 'orders/page?' + query;
    }

    function controls() {
        prev.hidden = next.hidden = latest.hidden = Boolean(orderId);
        prev.disabled = latest.disabled = loading || cursors.length === 1;
        next.disabled = loading || !nextCursor;
        list.setAttribute('aria-busy',String(loading));
        info.textContent = loading ? '正在查询订单…' : orderId ? '精确查询 · 订单 ' + orderId :
            '第 ' + cursors.length + ' 页 · 本页 ' + count + ' 笔';
    }

    function orderRow(sale,previous) {
        // 同一店铺的物流草稿按订单号隔离，翻页或切换筛选后仍可继续填写。
        const row = drawRow(sale,previous,() => {
            if (active && list.contains(row)) return load(cursors);
        });
        row.dataset.orderId = sale.orderId;
        const input = row.querySelector('.shipping-form input');
        if (input) {
            input.value = drafts.get(sale.orderId) || '';
            input.oninput = () => {
                if (input.value) drafts.set(sale.orderId,input.value);
                else drafts.delete(sale.orderId);
            };
        } else if (sale.orderStatus !== 'TO_SHIP') drafts.delete(sale.orderId);
        return row;
    }

    function display(result,stack,live) {
        const items = orderId ? result : result.items;
        const more = !orderId && result.hasMore;
        if (!Array.isArray(items) || (!orderId && typeof result.hasMore !== 'boolean') ||
            (more && (!items.length || typeof result.nextCursor !== 'string' || !result.nextCursor ||
                stack.includes(result.nextCursor)))) throw new Error('订单分页数据异常，请重新查询。');

        // 有草稿的订单若被挤出首屏，不把它拼到另一页，也不提前推进游标。
        const retained = new Set(items.map(item => String(item.orderId)));
        const blocked = live && [...list.children].some(row =>
            !retained.has(row.dataset.orderId) && DeskLive.inUse(row));
        const empty = orderId ? '没有找到本店订单。' : stack.length > 1 ? '本页已无订单，请返回上一页或回到最新。' :
            ready ? '暂无可发货订单。' : '本店暂无订单。';
        const editing = '订单有更新，已保留正在编辑的内容。';
        if (blocked) {
            changes.textContent = editing;
            return false;
        }
        // 仅行内容延后替换时，列表顺序已经更新，游标必须跟随新的末行。
        const deferred = DeskLive.rows(list,items,'orderId',orderRow,empty,live) === false;
        cursors = stack;
        nextCursor = more ? result.nextCursor : null;
        count = items.length;
        if (stack.length === 1) updated = false;
        changes.textContent = deferred ? editing : updated ? '订单有更新，回到最新查看。' : '';
        retry.hidden = true;
        controls();
        if (deferred) return false;
    }

    async function load(stack, {focusShip=false,scroll=false}={}) {
        const current = ++generation;
        const hash = location.hash;
        const valid = () => active && current === generation && hash === location.hash;
        loading = true;
        retry.hidden = true;
        changes.textContent = '';
        controls();
        try {
            const result = await request(path(stack.at(-1)));
            if (!valid()) return;
            display(result,stack,false);
            if (focusShip) list.querySelector('.shipping-form input')?.focus();
            if (scroll) form.scrollIntoView({block:'start'});
        } catch (error) {
            if (!valid()) return;
            changes.textContent = error instanceof TypeError ? '订单显示异常，请重试。' : error.message;
            retry.hidden = false;
            retry.onclick = () => load(stack,{focusShip,scroll});
        } finally {
            if (valid()) {
                loading = false;
                controls();
            }
        }
    }

    function enter(route) {
        const exact = route.orderId;
        const toShip = !exact && route.state === 'TO_SHIP';
        const reset = !active || exact !== orderId || ready !== toShip;
        active = true;
        orderId = exact;
        ready = toShip;
        if (reset) {
            cursors = [null];
            nextCursor = null;
            updated = false;
            count = 0;
            list.replaceChildren();
            form.elements.orderId.value = orderId;
        }
        get('sales-all').setAttribute('aria-current',!orderId && !ready ? 'page' : 'false');
        get('sales-ready').setAttribute('aria-current',ready ? 'page' : 'false');
        return load(cursors,{focusShip:route.ship && reset});
    }
    function leave() {
        ++generation;
        active = false;
    }

    form.onsubmit = event => {
        event.preventDefault();
        const id = form.elements.orderId.value.trim();
        const hash = '#sales' + (id ? '?orderId=' + encodeURIComponent(id) : '');
        if (location.hash === hash) return load([null]);
        location.hash = hash;
    };
    for (const link of [get('sales-all'),get('sales-ready')]) {
        link.onclick = event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || location.hash !== link.hash) return;
            event.preventDefault();
            form.elements.orderId.value = '';
            return load([null]);
        };
    }
    prev.onclick = () => !prev.disabled && load(cursors.slice(0,-1),{scroll:true});
    next.onclick = () => !next.disabled && load([...cursors,nextCursor],{scroll:true});
    latest.onclick = () => !latest.disabled && load([null],{scroll:true});

    function livePath(changed) {
        if (!active) return null;
        if (cursors.length === 1) return path(null);
        // 校准信号不代表一定有新订单，历史页只在收到业务事件时提示。
        if (changed) {
            updated = true;
            changes.textContent = '订单有更新，回到最新查看。';
        }
        return null;
    }
    function apply(result) {
        if (!active || loading || cursors.length > 1) return;
        return display(result,cursors,true);
    }
    return {enter,leave,livePath,apply};
}
