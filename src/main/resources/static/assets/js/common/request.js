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
    const logout = path === 'session' && method === 'DELETE';
    // 注销必须沿用打开页面时的身份。重读会话会把另一标签页刚登录的账号当作退出目标。
    if (logout && (!Number.isSafeInteger(activeUser) || activeUser <= 0))
        throw new Error('无法确认当前账号，请刷新页面。');
    if (logout || (activeUser && path.startsWith('me/'))) headers['X-Expected-User'] = String(activeUser);
    const response = await fetch(path.startsWith('/') ? path : '/api/' + path, {
        method, cache:'no-store',
        headers,
        body:data ? JSON.stringify(data) : undefined
    }).catch(cause => {
        // 只在 fetch 被拒绝时标为网络错误。页面脚本自身也可能抛出 TypeError。
        throw Object.assign(new Error('连接失败，请刷新重试。',{cause}),{network:true});
    });
    if (response.ok) return [201,204].includes(response.status) ? null : response.json();
    const problem = await response.json().catch(() => ({}));
    if (response.status === 401) $('sign-in').hidden = false;
    const message = response.status === 401 ? '请先登录顾客账户。' :
        response.status === 403 ? '账户已切换或无权操作，请重新登录。' : problem.detail;
    throw Object.assign(new Error(message || '操作未完成，请刷新页面。'), {status:response.status});
}

export function feedback(error) {
    $('message').textContent = error instanceof TypeError ? '页面显示异常，请重新加载页面。' : error.message;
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
    if (typeof Gogo.storeAccount !== 'function') {
        throw new Error('页面资源版本不一致，请强制刷新页面后重试。');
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
