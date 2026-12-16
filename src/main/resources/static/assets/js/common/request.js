export const $ = id => document.getElementById(id);

export function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
}

let activeUser;
export async function api(path, method='GET', data) {
    const headers = data ? {'Content-Type':'application/json'} : {};
    if (activeUser && path.startsWith('me/')) headers['X-Expected-User'] = String(activeUser);
    const response = await fetch(path.startsWith('/') ? path : '/api/' + path, {
        method, cache:'no-store',
        headers,
        body:data ? JSON.stringify(data) : undefined
    });
    if (response.ok) return [201,204].includes(response.status) ? null : response.json();
    const problem = await response.json().catch(() => ({}));
    if (response.status === 401) $('sign-in').hidden = false;
    const message = response.status === 401 ? '请先登录顾客账户。' :
        response.status === 403 ? '账户已切换或无权操作，请重新登录。' : problem.detail;
    throw Object.assign(new Error(message || '操作未完成，请刷新页面。'), {status:response.status});
}

export function feedback(error) {
    $('message').textContent = error instanceof TypeError ? '连接失败，请刷新重试。' : error.message;
}

export async function customer(fullProfile=false) {
    const login = $('sign-in');
    login.href = Gogo.login();
    let account;
    try { account = await api('me'); }
    catch (error) {
        if (error.status === 401) location.replace(login.href);
        throw error;
    }
    Gogo.storeAccount(account);
    if (account.roleCode !== 'customer') {
        if (location.pathname === '/profile.html') location.replace('/admin.html');
        login.hidden = false;
        login.textContent = '切换账号';
        throw new Error('请使用顾客账户。');
    }
    $('message').textContent = '';
    activeUser = account.userId;
    return fullProfile ? account : activeUser;
}

// 返回页面时重新校验会话及待确认请求，避免沿用前一账号的缓存。
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
