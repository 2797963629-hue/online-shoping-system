const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json} = require('./page.cjs');

function desk(scope,profile,status=204) {
    const requests = [], notices = [];
    const p = page('/'+scope+'.html',async (url,options) => {
        requests.push([url,options.method,options.headers?.['X-Expected-User']]);
        return json(null,status);
    });
    const buttons = [...p.html.matchAll(/<button\b[^>]*\bdata-logout\b/g)].map(() => p.document.createElement('button'));
    const query = p.document.querySelectorAll;
    p.document.querySelectorAll = selector => selector === '[data-logout]' ? buttons : query(selector);
    p.window.alert = msg => notices.push(msg);
    p.location.reload = () => notices.push('reload');
    p.script('common/desk.js');
    p.script('common/desk-live.js');
    if (profile) {
        const root = p.get(scope === 'merchant' ? 'manage' : 'platform');
        p.run('DeskLive').connect(scope,root,() => false).identify(profile.ownerId ?? profile.userId);
        p.run('Desk').account(profile);
    }
    return {...p,buttons,notices,requests};
}

for (const [scope,profile,expected] of [
    ['merchant',{shopId:42,ownerId:7,shopName:'茶坊',loginName:'店主',enabled:true},'7'],
    ['admin',{userId:19,loginName:'管理员',roleCode:'admin'},'19']
]) {
    test(scope+' 的菜单与侧栏同时注销，只提交一次绑定账号并返回商城',async () => {
        const p = desk(scope,profile);
        await Promise.all([p.buttons[0].click(),p.buttons[1].click()]);
        assert.deepEqual(p.requests,[['/api/session','DELETE',expected]]);
        assert.deepEqual(p.redirects,['https://test.invalid/shop.html']);
        assert.deepEqual(p.notices,[]);
    });
    test(scope+' 旧页面注销遇到换号，先提示再刷新，不重试或跳到商城',async () => {
        const p = desk(scope,profile,403);
        p.gogo.bindUser(29);
        await p.buttons[1].click();
        assert.deepEqual(p.notices,['账号已切换，未退出当前账号。','reload']);
        assert.deepEqual(p.requests,[['/api/session','DELETE',expected]]);
        assert.deepEqual(p.redirects,[]);
    });
    test(scope+' 尚未绑定身份时不向服务器发出注销请求',async () => {
        const p = desk(scope);
        p.gogo.bindUser(29);
        await p.buttons[0].click();
        assert.deepEqual(p.requests,[]);
        assert.deepEqual(p.redirects,[]);
        assert.match(p.get('message').textContent,/刷新/);
    });
}
