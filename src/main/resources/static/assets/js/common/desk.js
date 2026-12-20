// 两类工作台共用界面元素。业务状态与操作权限以各自接口为准。
const Desk = (() => {
    const {node,icon,link} = Gogo;
    const menu = document.getElementById('account-menu');
    const heading = document.getElementById('desk-title');
    const homeTitle = heading.textContent;
    const format = new Intl.NumberFormat('zh-CN',{style:'currency',currency:'CNY'});
    const money = value => format.format(value);
    const stamp = value => value.replace('T',' ').slice(5,16);
    const empty = text => node('p',text,'desk-empty');

    function activate(id) {
        for (const section of document.querySelectorAll('[data-tab]')) section.hidden = section.id !== id;
        for (const anchor of document.querySelectorAll('.work-tabs a')) {
            if (anchor.hash === '#' + id) {
                anchor.setAttribute('aria-current','page');
                heading.textContent = id === 'overview' ? homeTitle :
                    anchor.querySelector('span')?.textContent || anchor.textContent;
            } else anchor.removeAttribute('aria-current');
        }
        document.title = heading.textContent + ' · 购go';
        menu.open = false;
    }
    let accountId;
    function account(profile) {
        accountId = profile.ownerId ?? profile.userId;
        document.getElementById('account-name').textContent = profile.loginName;
        document.getElementById('account-id').textContent = '用户编号 ' + accountId;
        if (profile.shopId) {
            const name = document.getElementById('store-name');
            name.textContent = name.title = profile.shopName;
            document.getElementById('account-store').textContent = '店铺编号 ' + profile.shopId + ' · ' +
                (profile.enabled ? '营业中' : '已暂停营业');
        }
    }
    function unread(total) {
        const badge = document.getElementById('desk-unread');
        badge.hidden = !total;
        badge.textContent = total > 99 ? '99+' : String(total);
        badge.setAttribute('aria-label',total + ' 条未读');
    }
    function authError(status) {
        menu.hidden = true;
        const login = document.getElementById('login');
        login.href = Gogo.login();
        login.hidden = false;
        login.textContent = status === 401 ? '前往登录' : '切换账号';
        if (status === 401) location.replace(login.href);
    }
    document.addEventListener('click', event => {
        if (!menu.contains(event.target) || event.target.closest('.menu a')) menu.open = false;
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !menu.open) return;
        menu.open = false;
        menu.querySelector('summary').focus({preventScroll:true});
    });
    let exiting = false;
    for (const button of document.querySelectorAll('[data-logout]')) {
        button.onclick = async () => {
            if (exiting) return;
            exiting = true;
            try {
                if (!accountId) throw new Error();
                const headers = Gogo.userHeaders(accountId);
                const result = await fetch('/api/session',{method:'DELETE',headers});
                if (result.status === 403) {
                    window.alert('账号已切换，未退出当前账号。');
                    return location.reload();
                }
                if (!result.ok && result.status !== 401) throw new Error();
                location.replace('/shop.html');
            } catch {
                menu.open = false;
                document.getElementById('message').textContent = '未能退出，请刷新页面后重试。';
                exiting = false;
            }
        };
    }
    function disc(symbol, tone) {
        const wrap = node('span',null,'disc ' + tone);
        wrap.append(icon(symbol));
        return wrap;
    }
    function metrics(entries, cls) {
        const grid = node('div',null,'metrics ' + cls);
        for (const [label,value,symbol,tone,href] of entries) {
            const tile = href ? link(href) : node('div');
            tile.className = 'metric';
            const text = node('div');
            const number = node('strong',value);
            if (String(value).length > 11) number.className = 'long-number';
            text.append(node('span',label),number);
            tile.append(disc(symbol,tone),text);
            if (cls === 'todos') tile.append(icon('right'));
            grid.append(tile);
        }
        return grid;
    }
    function panel(title,target,label,caption) {
        const box = node('section',null,'panel');
        const head = node('div',null,'panel-head');
        const more = link(target,label,null,'more');
        more.append(icon('right'));
        head.append(typeof title === 'string' ? node('h2',title) : title);
        if (caption) head.append(node('span',caption));
        head.append(more);
        box.append(head);
        return box;
    }
    function table(headers,rows) {
        const grid = node('table');
        const header = grid.createTHead().insertRow();
        for (const label of headers) {
            const th = node('th',label);
            th.scope = 'col';
            header.append(th);
        }
        const body = grid.createTBody();
        for (const row of rows) {
            const tr = body.insertRow();
            row.forEach((value,i) => {
                const td = tr.insertCell();
                td.dataset.label = headers[i];
                td.append(value ?? '—');
            });
        }
        return grid;
    }
    function filterLabel(tab,label) {
        const info = node('div',null,'active-filter');
        info.append(node('strong',label),link('#' + tab,'清除筛选',null,'reset-view'));
        return info;
    }
    return {activate,account,unread,authError,stamp,money,panel,disc,metrics,table,empty,filterLabel};
})();
