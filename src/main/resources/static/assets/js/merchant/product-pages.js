// 页码、筛选随工作台链接恢复。库存调整和商品编辑草稿独立于当前结果页。
function createProductPages(request,drawRow) {
    const get = name => document.getElementById('product-' + name);
    const list = document.getElementById('items');
    const form = get('filter'), keyword = get('keyword'), state = get('state');
    const info = get('info'), notice = get('notice'), retry = get('retry');
    const prev = get('prev'), next = get('next'), target = get('page'), jump = get('go');
    const pageSize = 20;
    let selection, generation = 0, last = 1;

    function path({page,keyword,state}) {
        const params = new URLSearchParams({page,pageSize});
        if (keyword) params.set('keyword',keyword);
        if (state) params.set('state',state);
        return 'products/page?' + params;
    }

    function go(query,replace=false) {
        const params = new URLSearchParams();
        if (query.keyword) params.set('keyword',query.keyword);
        if (query.state) params.set('state',query.state);
        if (query.page > 1) params.set('page',query.page);
        const hash = '#products' + (params.size ? '?' + params : '');
        if (hash !== location.hash) history[replace ? 'replaceState' : 'pushState'](null,'',hash);
        if (!replace) form.scrollIntoView({block:'start'});
        return enter();
    }

    function display(data,live) {
        const {items,total,page} = data;
        if (!Array.isArray(items) || !Number.isSafeInteger(total) || total < 0 ||
            page !== selection.page || data.pageSize !== pageSize || items.length > pageSize) {
            throw new Error('商品分页数据异常，请重试。');
        }
        // 缺货补货、上下架等操作可能移走末页。实时回读不得留下跨页的编辑行。
        if (live) {
            const ids = new Set(items.map(item => String(item.productId)));
            if ([...list.children].some(row => !ids.has(row.dataset.productId) && DeskLive.inUse(row))) {
                notice.textContent = '商品有更新，已保留正在填写的调整。';
                return false;
            }
        }
        last = Math.max(1,Math.ceil(total/pageSize));
        if (page > last) return go({...selection,page:last},true);
        const empty = selection.keyword || selection.state ? '没有匹配的商品，请调整筛选条件。' : '暂无商品，可点击新增商品开始发布。';
        const deferred = DeskLive.rows(list,items,'productId',drawRow,empty,live) === false;
        const label = '共 ' + total + ' 件商品 · 第 ' + page + ' / ' + last + ' 页';
        if (info.textContent !== label) info.textContent = label;
        notice.textContent = deferred ? '商品有更新，已保留正在填写的调整。' : '';
        retry.hidden = true;
        prev.disabled = page <= 1;
        next.disabled = page >= last;
        target.max = String(last);
        if (!live) target.value = String(page);
        target.disabled = jump.disabled = last <= 1;
        if (deferred) return false;
    }

    async function enter() {
        const current = ++generation;
        const hash = location.hash;
        const params = new URLSearchParams(hash.split('?')[1]);
        const value = params.get('state');
        const page = Number(params.get('page'));
        const query = {
            state:['ON_SALE','SOLD_OUT','OFF_SHELF','BLOCKED'].includes(value) ? value : '',
            keyword:(params.get('keyword') || '').trim(),
            page:Number.isSafeInteger(page) && page > 0 ? page : 1
        };
        // 末页缩短时只修正页码，搜索框里尚未提交的文字仍属于用户。
        const filtersChanged = !selection || selection.keyword !== query.keyword || selection.state !== query.state;
        if (filtersChanged) {
            keyword.value = query.keyword;
            state.value = query.state;
        }
        if (filtersChanged || selection.page !== query.page) list.replaceChildren();
        selection = query;
        const valid = () => generation === current && location.hash === hash;
        prev.disabled = next.disabled = target.disabled = jump.disabled = true;
        retry.hidden = true;
        info.textContent = '正在查询商品…';
        notice.textContent = '';
        list.setAttribute('aria-busy','true');
        try {
            const data = await request(path(query));
            if (valid()) return display(data,false);
        } catch (error) {
            if (!valid()) return;
            info.textContent = '商品读取失败';
            notice.textContent = error instanceof TypeError ? '商品显示异常，请重试。' : error.message;
            retry.hidden = false;
        } finally {
            if (valid()) list.setAttribute('aria-busy','false');
        }
    }

    function leave() {
        ++generation;
        selection = null;
    }

    function filter() {
        return go({page:1,keyword:keyword.value.trim(),state:state.value});
    }
    form.onsubmit = event => { event.preventDefault(); return filter(); };
    state.onchange = filter;
    get('clear').onclick = () => {
        keyword.value = state.value = '';
        return go({page:1});
    };
    prev.onclick = () => !prev.disabled && go({...selection,page:selection.page-1});
    next.onclick = () => !next.disabled && go({...selection,page:selection.page+1});
    get('jump').onsubmit = event => {
        event.preventDefault();
        const page = Number(target.value);
        if (!jump.disabled && Number.isInteger(page) && page >= 1 && page <= last) return go({...selection,page});
    };
    retry.onclick = enter;

    // 编号也可能命中其他商品的名称，冲突重读必须精确匹配编号。
    async function latest(id) {
        for (let page = 1; ; ++page) {
            const {items,total} = await request(path({page,keyword:String(id)}));
            const item = items.find(item => item.productId === id);
            if (item) return item;
            if (!items.length || page * pageSize >= total) throw new Error('未找到原商品，请刷新后重试。');
        }
    }

    return {enter,leave,latest,livePath:() => selection && path(selection),
        apply:data => selection && display(data,true)};
}
