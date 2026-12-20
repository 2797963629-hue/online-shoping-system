const byId = id => document.getElementById(id);
const form = byId('auth');
const params = new URLSearchParams(location.search);
const dest = Gogo.destination(params.get('next'));
const submit = form.querySelector('.submit');
const tabs = [byId('login-tab'),byId('register-tab')];
const username = byId('loginName');
const password = byId('password');
const confirmation = byId('confirmation');
const error = byId('error');
const reveal = byId('reveal');
let registering = params.get('mode') === 'register';
const catalogPage = ['/shop.html','/store.html','/product.html'].includes(dest.pathname);
if (catalogPage) {
    const back = new URL(dest);
    back.searchParams.delete('detail');
    byId('back').href = back.href;
}
function showPassword(show) {
    password.type = show ? 'text' : 'password';
    reveal.setAttribute('aria-label',show ? '隐藏密码' : '显示密码');
    reveal.setAttribute('aria-pressed',String(show));
    reveal.replaceChildren(Gogo.icon(show ? 'eye' : 'hide'));
}
function render() {
    const active = tabs[Number(registering)];
    document.title = active.textContent + ' · 购go';
    byId('auth-panel').setAttribute('aria-labelledby',active.id);
    for (const tab of tabs) {
        tab.setAttribute('aria-selected',String(tab === active));
        tab.tabIndex = tab === active ? 0 : -1;
    }
    form.classList.toggle('register', registering);
    password.value = confirmation.value = '';
    showPassword(false);
    password.autocomplete = registering ? 'new-password' : 'current-password';
    password.placeholder = registering ? '请输入至少 8 位密码' : '请输入密码';
    password.minLength = registering ? 8 : 1;
    byId('confirm-field').hidden = confirmation.disabled = !registering;
    confirmation.required = registering;
    error.hidden = true;
    submit.textContent = registering ? '注册并登录' : '登录';
}
reveal.onclick = () => showPassword(password.type === 'password');
tabs.forEach((tab,index) => {
    tab.onclick = () => {
        if (registering === Boolean(index)) return;
        registering = Boolean(index);
        render();
    };
    tab.onkeydown = event => {
        const target = {ArrowLeft:1-index,ArrowRight:1-index,Home:0,End:1}[event.key];
        if (target === undefined) return;
        event.preventDefault();
        tabs[target].click();
        tabs[target].focus();
    };
});
function setBusy(busy) {
    submit.disabled = busy;
    for (const tab of tabs) tab.disabled = busy;
    for (const input of [username,password,confirmation]) input.readOnly = busy;
}
function rateLimitMessage(response) {
    const raw = response.headers.get('Retry-After')?.trim();
    const seconds = Number(raw);
    const action = registering ? '注册' : '登录';
    const wait = /^\d+$/.test(raw) && Number.isSafeInteger(seconds) && seconds > 0
        ? seconds + ' 秒后' : '稍后';
    return action + '过于频繁，请' + wait + '再试。';
}
form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    error.hidden = true;
    setBusy(true);
    const loginName = username.value;
    const changed = () => username.value !== loginName;
    const mismatch = '账号信息已变化，请核对后重新登录。';
    try {
        if (registering && password.value !== confirmation.value) throw new Error('两次输入的密码不一致。');
        const response = await fetch(registering ? '/api/accounts' : '/api/session',{
            method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({loginName,password:password.value})
        }).catch(cause => {
            throw new Error(registering ? '未收到注册结果，请先尝试用刚填写的账号登录。' : '连接失败，请稍后再试。',{cause});
        });
        if (response.status === 429) throw new Error(rateLimitMessage(response));
        if (response.status === 401) throw new Error('登录名或密码不正确。');
        if (registering && response.status === 409) throw new Error('登录名已被使用，请更换或直接登录。');
        if (response.status === 400) throw new Error('请检查登录名和密码，密码至少 8 位且不能全是空格。');
        if (!response.ok) throw new Error('账户服务暂时不可用，请稍后再试。');
        const account = await response.json();
        if (changed() || !Number.isSafeInteger(account?.userId) || account.userId <= 0 ||
            typeof account.loginName !== 'string' ||
            loginName.trim().localeCompare(account.loginName,'zh-CN',{sensitivity:'base'}) !== 0 ||
            (account.roleCode !== 'customer' && (registering || account.roleCode !== 'admin')))
            throw new Error(mismatch);
        form.reset();
        if (account.roleCode === 'admin' && !catalogPage && dest.pathname !== '/admin.html')
            location.replace('/admin.html');
        else if (account.roleCode !== 'admin' && dest.pathname === '/admin.html')
            location.replace('/profile.html');
        else location.replace(dest.href);
    } catch (problem) {
        error.textContent = changed() ? mismatch :
            problem instanceof TypeError ? '登录页面异常，请重新加载。' : problem.message;
        error.hidden = false;
        setBusy(false);
    }
};
render();
