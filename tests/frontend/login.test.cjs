const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json,liveBrowser} = require('./page.cjs');

const next = '/product.html?productId=18&from=%2Fshop.html%3Fpage%3D2';
const customer = {userId:17,loginName:'小林',roleCode:'customer'};
function login(register,respond) {
    const calls=[];
    const p=page('/login.html?'+new URLSearchParams({next,mode:register?'register':'login'}),async (path,options)=>{
        calls.push({path,options});
        return respond(calls.length);
    });
    const clock=liveBrowser(p);
    p.script('customer/login.js');
    p.get('loginName').value=customer.loginName;
    p.get('password').value='test-only';
    if (register) p.get('confirmation').value=p.get('password').value;
    return {...p,...clock,calls,submit:()=>p.get('auth').submit()};
}
function limited(value) {
    const response=json({detail:'服务端原始内容'},429);
    response.headers.get=key=>key.toLowerCase()==='retry-after'?value:null;
    return response;
}

for (const register of [false,true]) {
    const label=register?'注册':'登录';
    test(label+'遇到 429 显示等待秒数，保留输入与回跳，仅由用户手动重试',async ()=>{
        const m=login(register,n=>n===1?limited('23'):json(customer,register?201:200));
        await m.submit();
        assert.equal(m.get('error').hidden,false);
        assert.match(m.get('error').textContent,new RegExp(label+'.*频繁.*23\\s*秒'));
        assert.equal(m.get('loginName').value,customer.loginName);
        assert.equal(m.get('password').value,'test-only');
        assert.equal(m.get('confirmation').value,register?'test-only':'');
        assert.equal(m.get('register-tab').attrs['aria-selected'],String(register));
        assert.equal(m.get('confirm-field').hidden,!register);
        assert.equal(m.get('auth').querySelector('.submit').disabled,false);
        await m.tick(60000);
        assert.equal(m.calls.length,1);
        assert.deepEqual(m.redirects,[]);
        await m.submit();
        assert.deepEqual(m.calls.map(c=>c.path),Array(2).fill(register?'/api/accounts':'/api/session'));
        assert.deepEqual(m.redirects,[m.location.origin+next]);
    });
}

test('无效 Retry-After 只给出中文提示，不回显异常内容或伪造秒数',async ()=>{
    for (const value of [null,'0','-5','1.5','10s','<script>','9999999999999999999999']) {
        const m=login(false,()=>limited(value));
        await m.submit();
        assert.match(m.get('error').textContent,/频繁.*稍后/);
        assert.doesNotMatch(m.get('error').textContent,/秒|script|原始内容/);
        assert.equal(m.calls.length,1);
    }
});

test('请求处理中锁定输入和模式，连续提交只发一次，失败后可改账号',async ()=>{
    let release;
    const m=login(true,()=>new Promise(resolve=>{release=resolve;}));
    const pending=m.submit();
    await m.submit();
    m.get('login-tab').click();
    assert.equal(m.calls.length,1);
    for (const id of ['loginName','password','confirmation']) assert.equal(m.get(id).readOnly,true);
    release(limited('7'));
    await pending;
    for (const id of ['loginName','password','confirmation']) assert.equal(m.get(id).readOnly,false);
    m.get('login-tab').click();
    assert.equal(m.get('error').hidden,true);
    assert.equal(m.get('confirm-field').hidden,true);
});

test('不能把其他账号、错误角色或不完整的成功响应当作当前顾客注册成功',async ()=>{
    for (const account of [{...customer,loginName:'不同账号'},{...customer,roleCode:'admin'},{}]) {
        const m=login(true,()=>json(account,201));
        await m.submit();
        assert.deepEqual(m.redirects,[]);
        assert.equal(m.get('error').hidden,false);
        assert.doesNotMatch(m.get('error').textContent,/不同账号/);
        assert.equal(m.calls.length,1);
    }
});

test('登录名被自动填充改变后，旧账号成功响应不能触发回跳',async ()=>{
    let release;
    const m=login(false,()=>new Promise(resolve=>{release=resolve;}));
    const pending=m.submit();
    m.get('loginName').value='另一账号';
    release(json(customer));
    await pending;
    assert.deepEqual(m.redirects,[]);
    assert.equal(m.get('error').hidden,false);
});

test('旧账号的 429 不显示在新账号下，切换后允许手动提交',async ()=>{
    let release;
    const m=login(false,n=>n===1 ? new Promise(resolve=>{release=resolve;}) : json({...customer,loginName:'新账号'}));
    const pending=m.submit();
    m.get('loginName').value='新账号';
    release(limited('45'));
    await pending;
    assert.doesNotMatch(m.get('error').textContent,/45|频繁/);
    assert.match(m.get('error').textContent,/账号/);
    await m.submit();
    assert.deepEqual(m.redirects,[m.location.origin+next]);
});

test('管理员登录后仍按原角色规则跳转，登录名首尾空格与大小写不影响核对',async ()=>{
    const p=page('/login.html?next=%2Fcart.html',async ()=>json({userId:31,loginName:'ShopAdmin',roleCode:'admin'}));
    p.script('customer/login.js');
    p.get('loginName').value=' shopadmin ';
    await p.get('auth').submit();
    assert.deepEqual(p.redirects,[p.location.origin+'/admin.html']);
});
