const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {page,json,settle,liveBrowser} = require('./page.cjs');

async function inbox(t,{unread=1,readStatus=503}={}) {
    const state = {unread,readStatus,messageId:8,listStatus:200,postStatus:503};
    const base = '/api/me/conversations';
    const receipts = [],posts = [],calls = [],totals = [],denied = [];
    const p = page('/messages.html',async (url,options) => {
        calls.push({url,options});
        if (url === base) return json([{
            conversationId:3,channel:'PLATFORM',customerId:17,customerName:'甲',status:'OPEN',
            unreadCount:state.unread,lastMessage:'客服回复',updatedAt:'2026-12-20T09:00:00'
        }],state.listStatus);
        if (url === base+'/3/read' && options.method === 'PUT') {
            receipts.push(JSON.parse(options.body).messageId);
            if (state.readStatus === 204) state.unread = 0;
            return json(null,state.readStatus);
        }
        if (url === base+'/3/messages') {
            if (options.method === 'POST') {
                posts.push(JSON.parse(options.body));
                return json({conversationId:3},state.postStatus);
            }
            return json([{messageId:state.messageId,senderRole:'ADMIN',content:'答复'+state.messageId,
                createdAt:'2026-12-20T09:00:00'}]);
        }
        throw Error('意外请求 '+url);
    },{useLive:true});
    const browser = liveBrowser(p);
    p.context.crypto = {randomUUID};
    const root = p.get('inbox');
    const proto = Object.getPrototypeOf(root);
    Object.assign(proto,{scrollHeight:100,clientHeight:50,scrollTop:50});
    Object.defineProperty(proto,'lastElementChild',{get(){return this.lastChild;}});
    p.script('common/inbox.js');
    const box = p.window.Inbox.mount(root,{scope:'customer',userId:17,
        onUnread:n=>totals.push(n),onDenied:status=>denied.push(status)});
    t.after(box.destroy);
    await settle();
    browser.source().onopen();
    await browser.tick();
    return {...browser,state,receipts,posts,calls,totals,denied,root};
}

test('同一条已读回执持续 503 时只自动补试一次，后续通知和轮询不重复写，手动重试可恢复',async t=>{
    const m = await inbox(t);
    await m.tick(64000);
    assert.deepEqual(m.receipts,[8,8]);
    m.source().change('messages');
    await m.tick(30000);
    assert.deepEqual(m.receipts,[8,8]);
    assert.equal(m.totals.at(-1),1);
    assert.equal(m.root.querySelector('.gg-notice').hidden,false);
    m.state.readStatus = 204;
    await m.root.querySelector('.gg-retry').click();
    await settle();
    assert.deepEqual(m.receipts,[8,8,8]);
    assert.equal(m.totals.at(-1),0);
    assert.equal(m.root.querySelector('.gg-notice').hidden,true);
});

test('旧回执已耗尽重试，新消息仍能在断流重连后同步已读',async t=>{
    const m = await inbox(t);
    await m.tick(16000);
    m.source().onerror();
    await m.tick(1000);
    m.state.messageId = 9;
    m.state.readStatus = 204;
    m.source().onopen();
    await m.tick(6000);
    assert.deepEqual(m.receipts,[8,8,9]);
    assert.equal(m.totals.at(-1),0);
    assert.match(m.root.querySelector('.gg-messages').textContent,/答复9/);
});

test('会话读取 503 后仅可见时补读，不重发聊天，换号停止并清空页面',async t=>{
    const m = await inbox(t,{unread:0});
    const input = m.root.querySelector('textarea');
    input.value = '咨询订单';
    input.oninput();
    await m.root.querySelector('.gg-composer').submit();
    assert.equal(m.posts.length,1);
    m.state.listStatus = 503;
    m.source().change('messages');
    await m.tick();
    m.visible(false);
    const count = m.calls.length;
    await m.tick(8000);
    assert.equal(m.calls.length,count);
    m.visible(true);
    m.source().onopen();
    await m.tick();
    m.state.listStatus = 200;
    m.state.messageId = 9;
    await m.tick(5000);
    assert.match(m.root.querySelector('.gg-messages').textContent,/答复9/);
    assert.equal(input.value,'咨询订单');
    assert.equal(m.posts.length,1);
    m.state.listStatus = 403;
    m.source().change('messages');
    await m.tick();
    assert.deepEqual(m.denied,[403]);
    assert.equal(m.root.textContent,'');
    assert.equal(m.source(),undefined);
    assert.equal(m.timers.size,0);
    assert.ok(m.calls.every(c=>c.options.headers['X-Expected-User']==='17'));
});
