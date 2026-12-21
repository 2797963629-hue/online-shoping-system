// 共享导航、商品图与登录返回地址。接口文字只作为文本插入。
const Gogo = (() => {
    function node(tag, text, cls) {
        const elem = document.createElement(tag);
        if (text != null) elem.textContent = text;
        if (cls) elem.className = cls;
        return elem;
    }
    function icon(name) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('class','icon');
        svg.setAttribute('aria-hidden','true');
        const use = document.createElementNS(ns, 'use');
        use.setAttribute('href', '/assets/images/brand/icons.svg?v=202612211602#' + name);
        svg.append(use);
        return svg;
    }
    function link(href, label, symbol, cls) {
        const a = node('a', label, cls);
        a.href = href;
        if (symbol) a.prepend(icon(symbol));
        return a;
    }
    function picture(p, source, box = node('div', null, 'photo')) {
        const id = Number(p.productId);
        box.dataset.product = id;
        const cell = id >= 1001 && id <= 1008 ? id - 1001 : 8;
        box.style.setProperty('--x', (cell % 3) * 50 + '%');
        box.style.setProperty('--y', Math.floor(cell / 3) * 50 + '%');
        if (p.hasImage) {
            const img = node('img');
            img.alt = '';
            img.loading = 'lazy';
            img.onerror = () => img.remove();
            img.src = source || '/products/' + id + '/image?v=' + p.editVersion;
            box.append(img);
        }
        return box;
    }

    const here = () => location.pathname + location.search + location.hash;
    const login = (path = here()) => '/login.html?' + new URLSearchParams({next:path});
    function destination(raw) {
        const allowed = ['/shop.html','/product.html','/store.html','/profile.html','/cart.html','/checkout.html','/addresses.html',
            '/orders.html','/merchant.html','/admin.html','/messages.html'];
        try {
            const url = new URL(raw || '/profile.html', location.origin);
            if (url.origin === location.origin && allowed.includes(url.pathname)) return url;
        } catch { /* 无效的链接返回个人中心 */ }
        return new URL('/profile.html', location.origin);
    }

    // 交易页面沿用首次读取到的身份，供共用的履约和售后表单校验。
    let expectedUser, onDenied;
    function bindUser(id, deny) {
        if (expectedUser !== id) {
            unread(0);
            count();
        }
        expectedUser = id;
        onDenied = deny;
    }
    function userHeaders(id = expectedUser) {
        return id ? {'X-Expected-User':String(id)} : {};
    }
    function denied(response) {
        if (!onDenied || ![401,403].includes(response.status)) return false;
        onDenied(response.status);
        return true;
    }

    // 三端订单和售后共用。账号失效时交给所属页面清理，旧操作不能再触发读写。
    async function userRequest(url, options = {}) {
        const id = expectedUser;
        if (!id) return null;
        const response = await fetch(url,{...options,headers:{...options.headers,...userHeaders(id)}});
        if (id !== expectedUser || denied(response)) return null;
        return response;
    }

    let cartSequence = 0;
    const badge = node('span', '', 'cart-badge');
    function count(items = []) {
        ++cartSequence;
        const total = items.reduce((n, item) => n + item.quantity, 0);
        badge.hidden = !total;
        badge.textContent = total > 99 ? '99+' : String(total);
        badge.setAttribute('aria-label', '共 ' + total + ' 件');
    }
    async function syncCart(userId) {
        const token = ++cartSequence;
        try {
            const headers = userHeaders(userId);
            const response = await fetch('/api/me/cart',{headers,cache:'no-store'});
            const items = response.ok ? await response.json() : null;
            if (token !== cartSequence) return;
            if (userId === expectedUser && denied(response)) return;
            count(items || []);
            return items;
        } catch {
            if (token !== cartSequence) return;
            count();
            return null;
        }
    }

    const jitter = ms => Math.floor(Math.random() * ms);
    const stockLimit = 64;
    const customerTopics = new Set(['cart','orders','profile','messages']);
    function stockScope(change) {
        const {topics,stockIds} = change;
        // 只接受当前协议的纯目录通知。混合主题、未知版本或任何无效编号都不能缩小回读范围。
        if (topics.length !== 1 || topics[0] !== 'catalog' || !Array.isArray(stockIds) ||
            !stockIds.length || stockIds.length > stockLimit ||
            Object.keys(change).some(key => key !== 'topics' && key !== 'stockIds')) return;
        if (stockIds.every(id => Number.isSafeInteger(id) && id > 0)) return stockIds;
    }

    // 每个队列串行读取。目录与私有消息分开排队，慢查询不会推迟另一类通知。
    function refreshQueue(refresh, catalog, active) {
        let timer, running = false, changes = new Set(), stockIds, urgent = false;

        // 公共目录变更会抵达所有浏览器。每批只抽一次延时，后续事件合并但不延后截止时间。
        // 仅主动操作、首屏及私有通知可以提前已有的后台回读。
        function schedule(retrying = false) {
            if (!active() || running || timer || !changes.size) return;
            const delay = retrying ? 2000 + (catalog ? jitter(2000) : 0) : 120 + (catalog && !urgent ? jitter(480) : 0);
            timer = setTimeout(flush, delay);
        }
        // 首个事件确定是否能缩小回读范围。全量、溢出或重试带回的全量要求不可被后续编号覆盖。
        function merge(topics, ids) {
            if (!changes.size) stockIds = ids && new Set(ids);
            else if (!ids) stockIds = undefined;
            else if (stockIds) {
                for (const id of ids) stockIds.add(id);
                if (stockIds.size > stockLimit) stockIds = undefined;
            }
            for (const topic of topics) changes.add(topic);
        }
        function enqueue(topics = ['*'], immediate = !catalog, ids) {
            merge(topics,ids);
            if (immediate && !urgent) {
                clearTimeout(timer);
                timer = null;
                urgent = true;
            }
            schedule();
        }
        async function flush() {
            timer = null;
            if (!active() || running) return;
            const batch = changes, batchIds = stockIds;
            changes = new Set();
            stockIds = undefined;
            urgent = false;
            running = true;
            let defer = false;
            try {
                defer = await refresh(batch,batchIds) === false;
            } catch {
                // 网络中断时保留旧画面和待刷新主题，不把读取失败渲染为空列表。
                defer = true;
            } finally {
                running = false;
                const fresh = changes.size > 0;
                if (defer) merge(batch,batchIds);
                schedule(!fresh);
            }
        }
        return {enqueue, pause() {
            clearTimeout(timer);
            timer = null;
            urgent = false;
        }};
    }

    // 一条连接可同时承载目录和顾客通知。首页分开校准，购物车和结算页一次校准已包含库存。
    function live(scope, refresh, {userId,catalogRefresh}={}) {
        let stream, retry, poll, active = false, connected = false, attempts = 0;
        const listen = new AbortController();
        const storefront = scope === 'storefront';
        const catalog = storefront || scope === 'catalog';
        const url = '/api/events?scope=' + encodeURIComponent(scope) +
            (storefront ? '&expectedUserId=' + encodeURIComponent(userId) : '');
        const primary = refreshQueue((batch,ids) => {
            if ((scope === 'customer' || storefront) && mast && location.pathname !== '/messages.html' &&
                (batch.has('messages') || batch.has('*'))) syncUnread();
            return scope === 'catalog' ? refresh(batch,ids) : refresh(batch);
        },scope === 'catalog',()=>active);
        const directory = storefront ? refreshQueue(catalogRefresh || refresh,true,()=>active) : null;

        function enqueue(topics,immediate,ids) {
            if (storefront && topics && !topics.includes('*')) {
                if (topics.includes('catalog')) directory.enqueue(['catalog'],immediate,catalogRefresh ? ids : undefined);
                const personal = topics.filter(topic=>topic !== 'catalog');
                if (personal.length) primary.enqueue(personal,true);
                return;
            }
            primary.enqueue(topics,storefront || immediate,ids);
            if (directory && catalogRefresh) directory.enqueue(undefined,immediate);
        }
        function calibrate() {
            clearTimeout(poll);
            poll = setTimeout(() => {
                enqueue();
                calibrate();
            }, connected ? 90000 + (catalog ? jitter(10000) : 0) : 10000 + (catalog ? jitter(2000) : 0));
        }
        function connect() {
            if (!active || !window.EventSource) return;
            let source;
            try { source = new EventSource(url); }
            catch { return; } // 浏览器拒绝建立长连接时仍可定时校准。
            stream = source;
            source.onopen = () => {
                if (source !== stream) return;
                attempts = 0;
                connected = true;
                calibrate();
                enqueue();
            };
            source.addEventListener('change', event => {
                if (source !== stream) return;
                try {
                    const change = JSON.parse(event.data);
                    const {topics,stockIds} = change;
                    if (!Array.isArray(topics)) return enqueue();
                    if (!catalog) return enqueue(topics);
                    if (!topics.length || topics.some(t => t !== 'catalog' && !(storefront && customerTopics.has(t)))) {
                        return enqueue([...topics,'*']);
                    }
                    if (stockIds !== undefined && !topics.includes('catalog')) return enqueue([...topics,'catalog']);
                    enqueue(topics,undefined,stockScope(change));
                } catch { enqueue(); }
            });
            source.onerror = () => {
                source.close();
                if (source !== stream) return;
                stream = null;
                if (connected) {
                    connected = false;
                    enqueue();
                    calibrate();
                }
                const backoff = Math.min(30000, 1000 * 2 ** attempts++);
                const spread = catalog ? Math.max(3000, backoff / 2) : 500;
                retry = setTimeout(connect, backoff + Math.random() * spread);
            };
        }
        function suspend() {
            active = connected = false;
            stream?.close();
            stream = null;
            primary.pause();
            directory?.pause();
            clearTimeout(poll);
            clearTimeout(retry);
        }
        function resume(event) {
            if (document.hidden || !navigator.onLine) return suspend();
            if (active) return;
            active = true;
            attempts = 0;
            calibrate();
            const recovering = catalog && event?.type === 'online';
            if (recovering) retry = setTimeout(connect, jitter(3000));
            else connect();
            enqueue(undefined,!recovering);
        }
        for (const event of ['pagehide','offline'])
            window.addEventListener(event,suspend,{signal:listen.signal});
        for (const event of ['pageshow','online'])
            window.addEventListener(event,resume,{signal:listen.signal});
        document.addEventListener('visibilitychange',resume,{signal:listen.signal});
        resume();
        return {request(topics) { enqueue(topics,true); }, stop() { listen.abort(); suspend(); }};
    }

    // 仅替换发生变化的记录，保留其他记录的焦点、输入、倒计时和图片节点。
    const snapshots = new WeakMap();
    function reconcile(parent, items, key, draw, protectedRow = () => false) {
        const previous = new Map();
        const ids = new Set(items.map(key));
        let deferred = false;
        for (const child of [...parent.children]) {
            const saved = snapshots.get(child);
            if (saved && ids.has(saved.id)) previous.set(saved.id,child);
            else if (saved && protectedRow(child)) deferred = true;
            else child.remove();
        }
        let next = parent.firstElementChild;
        for (const item of items) {
            const id = key(item);
            const signature = JSON.stringify(item);
            let child = previous.get(id);
            if (!child || snapshots.get(child).signature !== signature) {
                if (child && protectedRow(child)) deferred = true;
                else {
                    const updated = draw(item,child);
                    snapshots.set(updated,{id,signature});
                    if (child === next) next = updated;
                    if (child) child.replaceWith(updated);
                    child = updated;
                }
            }
            if (child !== next) parent.insertBefore(child,next);
            next = child.nextElementSibling;
        }
        return !deferred;
    }

    let unreadSequence = 0;
    const mailBadge = node('span','','cart-badge');
    function unread(total) {
        ++unreadSequence;
        mailBadge.hidden = !total;
        mailBadge.textContent = total > 99 ? '99+' : String(total);
        mailBadge.setAttribute('aria-label', total + ' 条未读');
    }
    async function syncUnread() {
        if (!expectedUser) return;
        const token = ++unreadSequence;
        try {
            const result = await fetch('/api/me/conversations/unread',{cache:'no-store',headers:userHeaders()});
            const data = result.ok ? await result.json() : null;
            if (token !== unreadSequence || denied(result)) return;
            if (data) unread(data.unreadCount);
            else if ([401,403].includes(result.status)) unread(0);
        } catch { /* 临时断线时保留角标，由下次补读恢复。 */ }
    }

    const mast = document.querySelector('[data-store-header]');
    function storeAccount(account) {
        bindUser(account?.userId);
        if (!mast) return;
        const admin = account?.roleCode === 'admin';
        for (const entry of mast.querySelectorAll('.shop-nav > a')) {
            entry.hidden = (entry.pathname === '/admin.html') !== admin;
        }
    }
    if (mast) {
        const brand = link('/shop.html', '购go', null, 'brand');
        const nav = node('nav',null,'shop-nav');
        nav.setAttribute('aria-label','主导航');
        const cart = link('/cart.html','购物车','cart');
        badge.hidden = true;
        cart.append(badge);
        const inbox = link('/messages.html','消息中心','messages');
        mailBadge.hidden = true;
        inbox.append(mailBadge);
        const admin = link('/admin.html','平台管理中心','shield');
        admin.hidden = true;
        nav.append(cart,inbox,link('/messages.html?channel=PLATFORM','联系客服','headset'),
            link('/profile.html','个人中心','user'),admin);
        const selected = ['/addresses.html','/orders.html'].includes(location.pathname) ? '/profile.html' : location.pathname;
        for (const a of nav.children) if (a.pathname === selected && !a.search) a.setAttribute('aria-current','page');
        mast.prepend(brand);
        mast.append(nav);
        const search = mast.querySelector('input[type=search]');
        if (search && location.pathname !== '/shop.html') search.value = new URLSearchParams(location.search).get('keyword') || '';
    }
    for (const brand of document.querySelectorAll('.brand')) {
        brand.setAttribute('aria-label','购go，返回商城');
        brand.innerHTML = '<img src="/assets/images/brand/bag.svg?v=202612211602" alt=""><span>购</span><i>go</i>';
    }
    for (const place of document.querySelectorAll('[data-icon]')) place.prepend(icon(place.dataset.icon));
    return {node,link,picture,icon,count,syncCart,login,destination,here,live,reconcile,bindUser,userHeaders,userRequest,storeAccount,unread};
})();
