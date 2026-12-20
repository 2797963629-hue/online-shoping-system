// 消息页与两个工作台共用会话视图。每次挂载固定一个身份，接口只接受该身份的请求。
window.Inbox = (() => {
    const {node,icon,link} = Gogo;
    const api = {customer:'me',merchant:'merchant',admin:'admin'};
    const drafts = new Map();
    const mounts = new WeakMap();
    const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
    const countText = n => n > 99 ? '99+' : String(n);
    const time = value => (value || '').replace('T',' ').slice(5,16);

    function button(text,cls,click) {
        const b = node('button',text,cls);
        b.type = 'button';
        b.onclick = click;
        return b;
    }

    function mount(root,options) {
        const {scope,userId,onUnread,onDenied,onSelect} = options;
        if (!Object.hasOwn(api,scope) || !positive(userId)) throw new Error('请先登录。');
        mounts.get(root)?.destroy();
        const customer = scope === 'customer';
        const admin = scope === 'admin';
        const base = '/api/' + api[scope] + '/conversations';
        const controller = new AbortController();
        const {signal} = controller;
        let subscription, stopped = false, sending = false, resolving = false, paging = false;
        let rows = [], selected = null, history = [], hasEarlier = false, loaded = false;
        let version = 0, syncing, again = false, reading = false;
        let entry = customer && options.context ? {...options.context} : null;
        let context = entry;
        let targetId = positive(options.conversationId);
        let currentKey, lastTotal, headerState, jumpToEnd = false;
        let readRetry, failedMessage, readBlocked = false;
        const idOf = row => row?.conversationId || 0;
        const listKey = row => idOf(row) || row.channel;
        const isPlatform = row => row.channel === 'PLATFORM';
        const label = row => customer ? isPlatform(row) ? '平台客服' : row.shopName || '商家客服' : row.customerName || '顾客';
        const symbol = row => !customer ? 'user' : isPlatform(row) ? 'headset' : 'shop';
        const contextKey = item => [item.channel,item.shopId,item.orderId,item.productId].join(':');
        const draftKey = row => [scope,userId,context ? contextKey(context) : idOf(row) || 'PLATFORM'].join('/');
        const draft = () => drafts.get(currentKey);

        function destroy() {
            if (stopped) return;
            stopped = true;
            ++version;
            subscription?.stop();
            clearTimeout(readRetry);
            controller.abort();
            mounts.delete(root);
            root.replaceChildren();
        }
        function denied(status) {
            if (stopped) return;
            destroy();
            onDenied?.(status);
        }
        async function request(path='',method='GET',body) {
            const headers = {'X-Expected-User':String(userId)};
            if (body) headers['Content-Type'] = 'application/json';
            const url = /^\/(api|products)\//.test(path) ? path : base + path;
            const response = await fetch(url,{method,headers,signal,cache:'no-store',
                body:body ? JSON.stringify(body) : undefined});
            if (response.status === 401 || response.status === 403) denied(response.status);
            if (!response.ok) {
                const problem = await response.json().catch(() => ({}));
                throw Object.assign(new Error(problem.detail || '消息服务暂时不可用，请稍后重试。'),{status:response.status});
            }
            return response.status === 204 || method === 'PUT' ? null : response.json();
        }
        const conversations = () => rows.reduce((n,row) => n+Number(row.unreadCount || 0),0);
        function updateUnread() {
            const total = conversations();
            if (total === lastTotal) return;
            lastTotal = total;
            count.textContent = total ? '未读 ' + countText(total) : '';
            count.hidden = !total;
            onUnread?.(total);
        }

        // DOM 只建一次，后续独立更新列表、消息记录和未读数。
        const shell = node('div',null,'gg-inbox');
        const side = node('section',null,'gg-conversations');
        const title = node('div',null,'gg-list-title');
        const count = node('span',null,'gg-unread-total');
        count.hidden = true;
        title.append(node('h2','会话列表'),count);
        if (customer) {
            const contact = button('平台客服','gg-platform',() => choose(rows.find(isPlatform) || {channel:'PLATFORM'}));
            contact.prepend(icon('headset'));
            title.append(contact);
        }
        const searchBox = node('label',null,'gg-search');
        const search = node('input');
        search.type = 'search';
        search.placeholder = customer ? '搜索店铺或消息' : '搜索顾客或消息';
        search.setAttribute('aria-label',search.placeholder);
        searchBox.append(icon('search'),search);
        const list = node('div',null,'gg-list');
        const noRows = node('p','正在读取会话…','gg-note');
        side.append(title,searchBox,list,noRows);

        const thread = node('section',null,'gg-thread');
        thread.setAttribute('aria-label','聊天记录');
        const empty = node('div',null,'gg-welcome');
        empty.append(icon('messages'),node('strong','正在读取会话…'));
        const header = node('div',null,'gg-thread-head');
        const nameBox = node('div',null,'gg-identity');
        const name = node('h2');
        const subline = node('span');
        nameBox.append(name,subline);
        header.append(nameBox);
        const resolve = button('标记已解决','gg-resolve',finish);
        resolve.prepend(icon('check'));
        if (admin) header.append(link('#disputes','售后争议','disputes','gg-ref'),resolve);
        const feed = node('div',null,'gg-feed');
        const older = button('加载更早消息','gg-older',loadEarlier);
        const messages = node('div',null,'gg-messages');
        messages.setAttribute('role','log');
        messages.setAttribute('aria-label','消息记录');
        feed.tabIndex = 0;
        const beginning = node('p','','gg-note');
        feed.append(older,beginning,messages);
        const newMessage = button('查看新消息','gg-new',scrollEnd);
        newMessage.append(icon('down'));
        newMessage.hidden = true;
        const composer = node('form',null,'gg-composer');
        const attachment = node('div',null,'gg-attachment');
        const input = node('textarea');
        input.rows = 2;
        // 服务端以 Unicode 码点计数，一个表情可能占两个 UTF-16 单元。
        input.maxLength = 2000;
        input.setAttribute('aria-label','输入消息');
        input.placeholder = '输入消息…';
        const tools = node('div',null,'gg-tools');
        const countChars = node('span');
        const send = node('button','发送','gg-send');
        send.type = 'submit';
        tools.append(node('span','Enter 发送，Shift + Enter 换行','gg-shortcut'),countChars,send);
        const feedback = node('p','','gg-feedback');
        feedback.setAttribute('role','status');
        composer.append(attachment,input,feedback,tools);
        thread.append(header,feed,newMessage,composer);
        const notice = node('div',null,'gg-notice');
        notice.setAttribute('role','status');
        const errorText = node('span');
        notice.append(errorText,button('重试','gg-retry',() => {
            resetReceipt();
            return refresh();
        }));
        notice.hidden = thread.hidden = older.hidden = true;
        shell.append(side,empty,thread,notice);
        root.replaceChildren(shell);

        function contextCard(item) {
            const card = node('div',null,'gg-context');
            if (positive(item.orderId)) {
                const id = positive(item.orderId);
                const path = admin ? '#disputes?orderId=' : customer ? '/profile.html?orderId=' : '#sales?orderId=';
                const ref = link(path + id,'订单 ' + id,'orders','gg-ref');
                if (admin) ref.append(node('small','查看相关争议'));
                ref.append(icon('right'));
                card.append(ref);
            }
            if (positive(item.productId)) {
                const product = link('/product.html?productId=' + positive(item.productId),
                    item.productName || '商品 ' + item.productId,'box','gg-ref');
                product.append(icon('right'));
                card.append(product);
            }
            return card;
        }
        function conversationRow(row) {
            const b = button(null,'gg-conversation',() => choose(row));
            b.dataset.id = listKey(row);
            const avatar = node('span',null,'gg-avatar' + (isPlatform(row) ? ' gg-service' : ''));
            avatar.append(icon(symbol(row)));
            const text = node('span',null,'gg-summary');
            const first = node('span',null,'gg-line');
            const title = node('strong',label(row));
            title.title = label(row);
            first.append(title,node('time',time(row.updatedAt)));
            const last = node('span',null,'gg-line');
            if (row.status === 'RESOLVED') last.append(node('span','已解决','gg-done'));
            last.append(node('span',row.lastMessage || '发起咨询','gg-preview'));
            if (row.unreadCount > 0) {
                const badge = node('span',countText(row.unreadCount),'gg-unread');
                badge.setAttribute('aria-label',row.unreadCount + ' 条未读');
                last.append(badge);
            }
            text.append(first,last);
            b.append(avatar,text);
            return b;
        }
        function showList() {
            updateUnread();
            const term = search.value.trim().toLowerCase();
            const items = [...rows];
            if (entry && !rows.some(row => matchesContext(row,entry))) items.unshift(entry);
            if (selected && !idOf(selected) && entry?.channel !== selected.channel) items.unshift(selected);
            const visible = items.filter(row => !term ||
                [label(row),row.lastMessage,row.customerId].some(value => String(value ?? '').toLowerCase().includes(term)));
            const focused = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
            Gogo.reconcile(list,visible,listKey,conversationRow);
            for (const button of list.children) {
                button.setAttribute('aria-current',String(!!selected && button.dataset.id === String(listKey(selected))));
                if (button.dataset.id === focused && document.activeElement !== button) button.focus({preventScroll:true});
            }
            noRows.hidden = visible.length > 0;
            noRows.textContent = term ? '没有匹配的会话' : '暂无会话';
        }
        function showHeader() {
            const row = selected;
            const state = JSON.stringify([listKey(row),label(row),row.customerId,row.status,context]);
            if (state === headerState) return;
            headerState = state;
            name.textContent = name.title = label(row);
            const resolved = row.status === 'RESOLVED';
            const role = customer ? isPlatform(row) ? '平台咨询' : '商家客服' : '顾客编号 ' + row.customerId;
            subline.textContent = role + (isPlatform(row) ? resolved ? ' · 已解决，新消息将重新开启会话' : ' · 咨询中' : '');
            resolve.hidden = resolved;
            attachment.hidden = !(context?.orderId || context?.productId);
            if (!attachment.hidden) attachment.replaceChildren(node('span','正在咨询'),contextCard(context));
        }
        function messageRow(message) {
            const mine = message.senderRole === scope.toUpperCase();
            const line = node('div',null,'gg-message' + (mine ? ' gg-mine' : ''));
            const text = node('div',null,'gg-bubble');
            if (message.orderId || message.productId) text.append(contextCard(message));
            text.append(node('p',message.content));
            const from = mine ? '我' : label(selected);
            line.append(node('time',from + '　' + time(message.createdAt)),text);
            return line;
        }

        const atBottom = () => feed.scrollHeight - feed.clientHeight - feed.scrollTop < 42;
        function scrollEnd() {
            feed.scrollTop = feed.scrollHeight;
            newMessage.hidden = true;
            markRead();
        }
        function showMessages(incoming,prepend=false) {
            const sticky = jumpToEnd || !loaded || atBottom();
            const previous = history.at(-1)?.messageId;
            const top = feed.scrollTop;
            const height = feed.scrollHeight;
            const all = new Map(history.map(message => [message.messageId,message]));
            for (const message of incoming) all.set(message.messageId,message);
            history = [...all.values()].sort((a,b) => a.messageId - b.messageId);
            if (failedMessage && (failedMessage !== history.at(-1)?.messageId || !selected.unreadCount))
                resetReceipt();
            if (!loaded || prepend) hasEarlier = incoming.length === 50;
            loaded = true;
            older.hidden = !hasEarlier;
            beginning.hidden = !!history.length;
            beginning.textContent = customer ? '有什么可以帮您？' : '暂无消息';
            Gogo.reconcile(messages,history,message => message.messageId,messageRow);
            if (prepend) feed.scrollTop = top + feed.scrollHeight - height;
            else if (sticky) scrollEnd();
            else if (history.at(-1)?.messageId !== previous) newMessage.hidden = false;
            jumpToEnd = false;
        }
        function resetReceipt() {
            clearTimeout(readRetry);
            readRetry = failedMessage = null;
            readBlocked = false;
        }
        function receiptNotice() {
            notice.hidden = !readBlocked;
            if (readBlocked) errorText.textContent = '已读状态未同步。';
        }
        async function markRead() {
            const id = idOf(selected);
            const messageId = history.at(-1)?.messageId;
            if (stopped || !id || !messageId || document.hidden || !selected.unreadCount ||
                reading || readRetry || readBlocked || !atBottom() || !root.isConnected) return;
            reading = true;
            const stamp = version;
            try {
                await request('/' + id + '/read','PUT',{messageId});
                if (stopped || stamp !== version || messageId !== history.at(-1)?.messageId) return;
                resetReceipt();
                selected.unreadCount = 0;
                showList();
            } catch {
                if (stopped || stamp !== version || messageId !== history.at(-1)?.messageId || !selected.unreadCount) return;
                // 同一条回执仅自动补试一次，轮询和重复通知不能重新开启写入。
                if (failedMessage === messageId) {
                    readBlocked = true;
                    receiptNotice();
                } else {
                    failedMessage = messageId;
                    readRetry = setTimeout(() => {
                        readRetry = null;
                        subscription.request(['messages']);
                    },5000);
                }
            } finally {
                reading = false;
                if (!stopped && (stamp !== version || messageId !== history.at(-1)?.messageId)) markRead();
            }
        }
        feed.onscroll = () => {
            if (atBottom()) {
                newMessage.hidden = true;
                markRead();
            }
        };
        async function loadEarlier() {
            if (paging || !hasEarlier || !history.length) return;
            const stamp = version;
            paging = older.disabled = true;
            try {
                const before = history[0].messageId;
                const earlier = await request('/' + idOf(selected) + '/messages?before=' + before);
                if (stopped || stamp !== version) return;
                showMessages(earlier,true);
                older.textContent = '加载更早消息';
            } catch {
                if (!stopped && stamp === version) older.textContent = '加载失败，点击重试';
            } finally {
                if (stamp === version) paging = older.disabled = false;
            }
        }
        function controls() {
            const busy = sending || resolving;
            input.readOnly = busy;
            const length = [...input.value.trim()].length;
            countChars.textContent = length + ' / 1000';
            input.setAttribute('aria-invalid',String(length > 1000));
            send.disabled = busy || !length || length > 1000;
            send.textContent = sending ? '发送中…' : '发送';
            resolve.disabled = busy;
            side.inert = busy;
        }
        function open(row) {
            ++version;
            resetReceipt();
            selected = row;
            targetId = idOf(row);
            history = [];
            loaded = hasEarlier = paging = older.disabled = false;
            older.hidden = newMessage.hidden = true;
            older.textContent = '加载更早消息';
            messages.replaceChildren();
            beginning.textContent = targetId ? '正在读取消息…' : '有什么可以帮您？';
            beginning.hidden = false;
            empty.hidden = true;
            thread.hidden = false;
            currentKey = draftKey(row);
            input.value = draft()?.text || '';
            feedback.textContent = '';
            showHeader();
            controls();
        }
        function matchesContext(row,item) {
            if (!item || row.channel !== item.channel) return false;
            return isPlatform(row) || (positive(item.shopId) && Number(row.shopId) === Number(item.shopId));
        }
        function choose(row) {
            if (sending || resolving || stopped) return;
            if (selected && idOf(selected) === idOf(row) && selected.channel === row.channel) return;
            // 切到其他会话不携带原商品或订单，切回时恢复尚未发送的关联草稿。
            context = matchesContext(row,entry) ? entry : null;
            open(row);
            showList();
            if (!context) onSelect?.(targetId || undefined);
            refresh();
        }
        search.oninput = showList;

        // 仅商品或订单入口缺少店铺编号时补读，发送时仍由服务端根据业务记录确定店铺。
        async function locateShop() {
            if (context?.channel !== 'MERCHANT' || positive(context.shopId)) return;
            const item = context;
            let source;
            if (positive(item.orderId)) {
                const orders = await request('/api/me/orders?orderId=' + positive(item.orderId));
                source = orders.find(order => Number(order.orderId) === Number(item.orderId));
            } else if (positive(item.productId)) {
                source = await request('/products/' + positive(item.productId));
            }
            if (!source?.shopId) throw new Error('未找到关联店铺，请从商品或订单重新进入。');
            item.shopId = source.shopId;
            item.shopName = source.shopName;
            if (!item.productName && item.productId) item.productName = source.productName;
        }

        async function sync() {
            const stamp = version;
            const [data] = await Promise.all([request(),locateShop()]);
            if (stopped || stamp !== version) return;
            rows = data;
            let current;
            if (context) current = rows.find(row => matchesContext(row,context)) || context;
            else if (targetId) current = rows.find(row => idOf(row) === targetId);
            else if (selected) current = rows.find(isPlatform) || selected;
            else current = rows[0] || (customer ? {channel:'PLATFORM'} : null);
            if (!current) {
                if (selected) ++version;
                resetReceipt();
                selected = null;
                thread.hidden = true;
                empty.hidden = false;
                empty.lastElementChild.textContent = targetId ? '找不到这条会话，请从左侧重新选择' : '暂无咨询消息';
                showList();
                return;
            }
            if (!selected || idOf(current) !== idOf(selected)) open(current);
            else {
                selected = current;
                showHeader();
            }
            showList();
            const id = idOf(selected);
            if (!id) return;
            const ticket = version;
            const recent = await request('/' + id + '/messages');
            if (stopped || ticket !== version) return;
            // 断线期间超过一页新消息时，补齐与已加载记录之间的间隔。
            const tail = history.at(-1)?.messageId;
            let page = recent;
            while (tail && page.length === 50 && page[0].messageId > tail) {
                const before = page[0].messageId;
                page = await request('/' + id + '/messages?before=' + before);
                if (stopped || ticket !== version) return;
                if (!page.length || page[0].messageId >= before) break;
                recent.unshift(...page);
            }
            showMessages(recent);
        }
        function refresh() {
            if (stopped) return Promise.resolve();
            if (syncing) {
                again = true;
                return syncing;
            }
            syncing = (async () => {
                do {
                    again = false;
                    try {
                        await sync();
                        if (!stopped) receiptNotice();
                    } catch (error) {
                        if (stopped) return;
                        errorText.textContent = error instanceof TypeError ? '连接失败，消息暂未更新。' : error.message;
                        notice.hidden = false;
                        if (!loaded) beginning.textContent = '消息暂时无法读取';
                        if (!selected) {
                            noRows.textContent = '会话暂时无法读取';
                            empty.lastElementChild.textContent = '请重试';
                        }
                        // 由公共队列按可见性、退避间隔补读，不重放发送或处理操作。
                        if (!again && (error.status >= 500 || error instanceof TypeError)) return false;
                    }
                } while (again && !stopped);
            })().finally(() => { syncing = null; });
            return syncing;
        }
        input.oninput = () => {
            if (!currentKey || sending) return;
            if (input.value) {
                if (input.value !== draft()?.text) drafts.set(currentKey,{text:input.value});
            } else drafts.delete(currentKey);
            feedback.textContent = [...input.value.trim()].length > 1000 ? '消息最多 1000 字，请精简后发送。' : '';
            controls();
        };
        input.onkeydown = event => {
            if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (!send.disabled) composer.requestSubmit();
        };
        composer.onsubmit = async event => {
            event.preventDefault();
            const content = input.value.trim();
            if (stopped || !selected || sending || resolving || !content || [...content].length > 1000) return;
            const key = currentKey;
            const current = draft()?.text === input.value ? draft() : {text:input.value};
            sending = true;
            controls();
            feedback.textContent = '';
            try {
                // 未收到响应时，原文重试沿用同一个请求号。
                current.requestId ||= crypto.randomUUID();
                drafts.set(key,current);
                const payload = {content,requestId:current.requestId};
                const initial = customer && (context || !idOf(selected));
                if (initial) {
                    payload.channel = context?.channel || 'PLATFORM';
                    if (positive(context?.orderId)) payload.orderId = positive(context.orderId);
                    if (positive(context?.productId)) payload.productId = positive(context.productId);
                }
                const result = await request(initial ? '' : '/' + idOf(selected) + '/messages','POST',payload);
                if (stopped) return;
                const id = positive(result.conversationId);
                if (!id) throw new Error('未收到会话编号，请重试。');
                ++version;
                drafts.delete(key);
                if (context === entry) entry = null;
                context = null;
                paging = older.disabled = false;
                selected = {...selected,conversationId:id,status:'OPEN'};
                targetId = id;
                currentKey = draftKey(selected);
                input.value = draft()?.text || '';
                attachment.hidden = true;
                jumpToEnd = true;
                onSelect?.(id);
                await refresh();
            } catch (error) {
                if (!stopped) feedback.textContent = error.status ? error.message : '未确认发送结果，保留原文重试可避免重复发送。';
            } finally {
                sending = false;
                if (!stopped) {
                    controls();
                    input.focus({preventScroll:true});
                }
            }
        };
        async function finish() {
            if (stopped || !admin || !selected || sending || resolving || selected.status === 'RESOLVED') return;
            resolving = true;
            controls();
            feedback.textContent = '';
            try {
                await request('/' + idOf(selected) + '/resolve','PUT',{});
                if (stopped) return;
                ++version;
                paging = older.disabled = false;
                await refresh();
            } catch (error) {
                if (!stopped) feedback.textContent = error.status ? error.message : '操作结果未知，请刷新确认。';
            } finally {
                resolving = false;
                if (!stopped) controls();
            }
        }
        const instance = {refresh,destroy};
        mounts.set(root,instance);
        // 后台借用工作台已有的同作用域订阅；顾客消息页独立订阅。
        subscription = (options.subscribe || Gogo.live)(scope,async topics => {
            if (!topics.has('*') && !topics.has('messages')) return;
            if (sending || resolving) return false;
            return refresh();
        });
        refresh();
        return instance;
    }
    return {mount};
})();
