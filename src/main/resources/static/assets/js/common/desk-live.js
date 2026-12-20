// 两个后台共用。界面主动发起的请求优先，实时读取只在同一账户、同一视图下提交。
const DeskLive = (() => {
    const snapshots = new WeakMap();

    function inUse(root) {
        if (root.contains(document.activeElement) &&
            !document.activeElement.matches('.after-heading input[type=checkbox],.order-events summary')) return true;
        if (root.querySelector('details[open]:not(.order-events)')) return true;
        return [...root.querySelectorAll('input:not([type=checkbox]),textarea')].some(field =>
            field.value !== field.defaultValue || field.validity.badInput);
    }

    function render(root, value, live, draw) {
        const signature = JSON.stringify(value);
        if (live && snapshots.get(root) === signature) return;
        if (live && inUse(root)) return false;
        draw();
        snapshots.set(root,signature);
    }

    function queue(root, rows, platform, refresh, address, live) {
        return render(root,[rows,address],live,() => {
            const previous = root.querySelector('.after-heading input');
            const focused = previous && document.activeElement === previous;
            afterSale.queue(root,rows,platform,refresh,address);
            const check = root.querySelector('.after-heading input');
            if (previous?.checked) {
                check.checked = true;
                check.onchange();
            }
            if (focused) check.focus({preventScroll:true});
        });
    }

    // 只替换变更的行。编辑中的行留在原位，其他行仍可以实时更新。
    function rows(root, data, key, create, empty, live) {
        if (!live || (!root.children.length && root.textContent)) root.replaceChildren();
        if (!data.length && empty && root.children.length === 1 && root.firstElementChild.textContent === empty) return;
        const focus = root.contains(document.activeElement) ? document.activeElement : null;
        const done = Gogo.reconcile(root,data,item => item[key],create,inUse);
        if (focus?.isConnected && document.activeElement !== focus) focus.focus({preventScroll:true});
        if (!root.children.length && empty) root.append(Desk.empty(empty));
        if (!done) return false;
    }

    function connect(scope, root, saving, onDenied) {
        let revision = 0, pending = 0, account, stream, denied = false;
        let mail, mailListener, mailGeneration = 0;
        function invalidate() { ++revision; }
        window.addEventListener('pagehide',invalidate);
        window.addEventListener('pagehide',() => {
            ++mailGeneration;
            leaveMessages(false);
            // 返回页面先重新核对账号和权限，旧订阅不能在 pageshow 抢先重连。
            stream?.stop();
            stream = null;
        });
        window.addEventListener('hashchange',invalidate);
        document.addEventListener('submit',invalidate,true);

        function deny(status) {
            if (denied) return;
            invalidate();
            ++mailGeneration;
            denied = true;
            stream?.stop();
            leaveMessages();
            Gogo.bindUser(null);
            Desk.unread(0);
            root.hidden = true;
            onDenied?.();
            for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
            Desk.authError(status);
            document.getElementById('message').textContent = '登录状态已变化，请重新登录。';
        }
        const headers = () => Gogo.userHeaders(account);
        function identify(userId) {
            if (denied || !userId || (account && account !== userId)) {
                deny(403);
                throw new Error('账户已切换，请重新登录。');
            }
            account = userId;
            Gogo.bindUser(account,deny);
        }
        function leaveMessages(refresh=true) {
            if (!mail) return;
            ++mailGeneration;
            mail.destroy();
            mail = null;
            if (refresh && !denied) stream.request(['messages']);
        }
        function openMessages() {
            if (!stream || denied) return;
            if (mail) return mail.refresh();
            ++mailGeneration;
            mail = Inbox.mount(document.getElementById('messages'),{
                scope,userId:account,onUnread:Desk.unread,onDenied:deny,
                // 同一工作台只开一条 SSE 连接，离开会话时只移除其监听。
                subscribe(_,listener) {
                    mailListener = listener;
                    return {request:stream.request,stop() { mailListener = null; }};
                }
            });
        }
        async function syncMessages(topics) {
            if (!topics.has('*') && !topics.has('messages')) return;
            if (!account || root.hidden) return false;
            if (mailListener) return mailListener(topics);
            const generation = ++mailGeneration;
            try {
                const response = await fetch('/api/' + scope + '/conversations/unread',{cache:'no-store',headers:headers()});
                if (generation !== mailGeneration) return;
                if ([401,403].includes(response.status)) return deny(response.status);
                if (!response.ok) return false;
                const {unreadCount} = await response.json();
                if (generation === mailGeneration) Desk.unread(unreadCount);
            } catch { return false; }
        }
        function track(request) {
            return async (...args) => {
                invalidate();
                ++pending;
                try { return await request(...args); }
                finally { --pending; }
            };
        }

        // 一批读取只校验一次登录态。整个批次完成前发生切页、手动刷新或提交则丢弃。
        function watch(plan) {
            async function refresh(topics) {
                if (topics.size === 1 && topics.has('messages')) return;
                if (denied || !document.getElementById('login').hidden) return;
                const busy = () => !account || root.hidden || pending || saving() ||
                    root.querySelector('[data-saving],[data-busy],.after-form button:disabled');
                if (busy()) return false;
                const token = revision;
                const hash = location.hash;
                const stale = () => token !== revision || hash !== location.hash || document.hidden;
                try {
                    const batch = plan(topics);
                    if (!batch) return;
                    const result = {};
                    // 商家目录已有当前店主编号，无需再读一次个人资料。
                    const paths = {identity:!batch.paths.catalog && '/api/me',...batch.paths};
                    await Promise.all(Object.entries(paths).map(async ([key,path]) => {
                        if (!path) return;
                        const url = key === 'identity' ? path : '/api/' + scope + '/' + path;
                        const response = await fetch(url,{cache:'no-store',headers:headers()});
                        if (!response.ok) throw Object.assign(new Error(),{status:response.status});
                        result[key] = await response.json();
                    }));
                    if (stale()) return false;
                    identify(result.catalog?.shop.ownerId ?? result.identity?.userId);
                    if (busy()) return false;
                    return batch.apply(result);
                } catch (error) {
                    if (denied) return;
                    if (!stale() && [401,403].includes(error.status)) return deny(error.status);
                    return false;
                }
            }
            async function sync(topics) {
                if (denied) return;
                const results = await Promise.all([syncMessages(topics),refresh(topics)]);
                if (results.includes(false)) return false;
            }
            // 页面绑定身份并成功打开管理区后才订阅。重复刷新复用当前连接。
            return () => {
                if (!denied && account && !root.hidden) stream ??= Gogo.live(scope,sync);
            };
        }
        return {identify,track,watch,invalidate,headers,deny,openMessages,leaveMessages};
    }
    return {connect,render,rows,queue,inUse,forget:root => snapshots.delete(root)};
})();
