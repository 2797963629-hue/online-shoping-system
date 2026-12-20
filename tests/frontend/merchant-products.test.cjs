const test = require('node:test');
const assert = require('node:assert/strict');
const {page,json,settle,liveBrowser} = require('./page.cjs');

const catalog = '/api/merchant/catalog';
const lightweight = catalog + '?includeProducts=false';
const pages = '/api/merchant/products/page';
const product = (productId,extra={}) => ({
    productId,productName:'茶杯'+productId,categoryId:2,unitPrice:26.8,stockQty:6,isActive:1,blocked:0,
    editVersion:5,hasImage:false,status:'ON_SALE',blockReason:null,description:'白瓷\n不烫手',specifications:'300 mL',...extra
});
const batch = (items,total=items.length,page=1) => json({items,total,page,pageSize:20});
const all = Array.from({length:21},(_,i) => product(i+1));

// 补足 page.cjs 没有的商品表单、模板和浏览器存储。字段及按钮直接从商家页面读取。
function forms(p) {
    const {get,context,document,html} = p;
    const create = document.createElement;
    document.createElement = tag => {
        const element = create(tag);
        element.classList.add = cls => { element.className += ' ' + cls; };
        return element;
    };
    function inflate(source,root) {
        const stack = [root];
        for (const [tag,close,name,attrs] of source.matchAll(/<(\/?)(\w+)\b([^>]*)>/g)) {
            if (close) { stack.pop(); continue; }
            const item = get(attrs.match(/\bid="([^"]+)"/)?.[1]) || document.createElement(name);
            item.className = attrs.match(/\bclass="([^"]+)"/)?.[1] || '';
            item.name = attrs.match(/\bname="([^"]+)"/)?.[1];
            item.maxLength = Number(attrs.match(/\bmaxlength="(\d+)"/)?.[1] || -1);
            stack.at(-1).append(item);
            if (!['img','input','br'].includes(name)) stack.push(item);
        }
        for (const form of [root,...root.querySelectorAll('form')]) {
            const fields = form.querySelectorAll('input,select,textarea').filter(n => n.name);
            form.elements = Object.fromEntries(fields.map(n=>[n.name,n]));
            form.reset = () => { for (const n of fields) n.value = n.defaultValue; };
        }
        return root.firstElementChild;
    }
    inflate(html.split('<form id="product"')[1].split('</form>')[0].split('>').slice(1).join('>'),get('product'));
    const template = html.split('<template id="item">')[1].split('</template>')[0];
    get('item').content = {firstElementChild:{cloneNode:()=>inflate(template,document.createElement('div'))}};
    const storage = new Map();
    Object.assign(context,{
        Option:function(label,value) { return Object.assign(document.createElement('option'),{textContent:label,value}); },
        FormData:function(form) { return Object.entries(form.elements).map(([name,n]) => [name,n.value]); },
        sessionStorage:{getItem:key=>storage.get(key) ?? null,setItem:(key,v)=>storage.set(key,v),removeItem:key=>storage.delete(key)},
        crypto:require('node:crypto')
    });
    context.history.pushState = context.history.replaceState;
}

async function merchant(respond,hash='#products',{useLive=false,read}={}) {
    const calls = [];
    const p = page('/merchant.html'+hash,async (path,options) => {
        const {pathname,searchParams:params} = new URL(path,'https://test.invalid');
        const call = {path,pathname,params,options};
        calls.push(call);
        const override = read?.(call);
        if (override) return override;
        if (path === '/api/me') return json({userId:7});
        if (path === catalog || path === lightweight) return json({
            shop:{ownerId:7,shopId:8,shopName:'小店',loginName:'小陶',enabled:1},pauseReason:null,
            products:path === catalog ? all : [],categories:[{categoryId:2,categoryName:'日用'}]
        });
        if (path === '/api/merchant/return-address') return json({recipient:'小陶'});
        if (path.startsWith('/api/merchant/stock-logs')) return json([]);
        if (path === '/api/merchant/overview') return json({
            summary:{shopId:8,paidOrders:3,sales:30,refundedOrders:1,refunds:10,netSales:20},
            toShipCount:0,pendingRefundCount:0,pendingInspectionCount:0,soldOutCount:0,toShipOrders:[]
        });
        return respond(call);
    },{useLive});
    const clock = useLive ? liveBrowser(p) : {};
    forms(p);
    for (const [,src] of p.html.matchAll(/<script src="\/assets\/js\/([^?"]+)/g)) {
        if (src !== 'common/ui.js') p.script(src);
    }
    p.window.dispatchEvent(new Event('pageshow'));
    await settle();
    async function navigate(hash) {
        p.location.hash = hash;
        p.window.dispatchEvent(new Event('hashchange'));
        await settle();
    }
    const list = p.get('items');
    return {...p,...clock,calls,navigate,list,editor:p.get('product'),live:()=>p.context.live('products'),
        ids:()=>list.children.map(n=>Number(n.dataset.productId)),control:key=>p.get('product-'+key),
        queries:()=>calls.filter(c=>c.pathname === pages).map(c=>Object.fromEntries(c.params))};
}

// Node 不提供本地文件选择和图片解码，保留页面原有的选图、预览和提交逻辑。
async function pictureEditor() {
    const writes=[];
    const m=await merchant(({pathname,options})=>{
        if (pathname===pages) return batch([product(1)]);
        writes.push(JSON.parse(options.body));
        return json(null,204);
    });
    m.list.querySelector('.edit').click();
    const input=m.get('picture'), error=m.get('edit-error'), save=m.editor.querySelector('.submit');
    m.get('preview').hasAttribute=key=>Boolean(m.get('preview')[key]);
    const files=new Map();
    Object.assign(m.context,{
        atob,
        FileReader:class {
            readAsDataURL(file) {
                if (file.readError) return this.onerror();
                this.result=file.url;
                this.onload();
            }
        },
        Image:class {
            set src(url) {
                const file=files.get(url);
                this.naturalWidth=file.width;
                this.naturalHeight=file.height;
                const finish=()=>file.broken ? this.onerror() : this.onload();
                if (file.slow) file.finish=finish;
                else finish();
            }
        }
    });
    function select(options={}) {
        const file={type:'image/png',size:1024,width:4000,height:3000,...options};
        const signature=file.signature || (file.type==='image/jpeg' ? '/9j/4AAQSkZJ' : 'iVBORw0KGgoA');
        file.url='data:'+file.type+';base64,'+signature;
        files.set(file.url,file);
        input.files=[file];
        input.onchange();
        return file;
    }
    return {...m,error,save,writes,select};
}

test('商品图片格式、大小、解码或尺寸不合规时阻止保存，保留草稿并允许重新选图',async ()=>{
    const m=await pictureEditor();
    m.editor.elements.productName.value='保留的草稿';
    for (const [options,hint] of [
        [{width:4097,height:1},/4096/],[{width:1,height:4097},/4096/],
        [{height:3001},/1200/],[{width:0},/无效|读取|损坏/],
        [{size:2097153},/2 MB/],[{size:0},/空|无效/],
        [{type:'image/gif'},/JPG.*PNG/],[{signature:'/9j/4AAQSkZJ'},/JPG.*PNG/],
        [{readError:true},/读取/],[{broken:true},/损坏|解码|读取/]
    ]) {
        m.select(options);
        await m.editor.submit();
        assert.equal(m.writes.length,0);
        assert.equal(m.save.disabled,true);
        assert.match(m.error.textContent,hint);
        assert.equal(m.editor.elements.productName.value,'保留的草稿');
    }
    const valid=m.select({size:2097152});
    assert.equal(m.error.textContent,'');
    assert.equal(m.save.disabled,false);
    await m.editor.submit();
    assert.deepEqual(m.writes.map(item=>item.imageData),[valid.url]);
});

test('文件选择被清空时丢弃仍在解码的图片，不上传或移除原图',async ()=>{
    const m=await pictureEditor();
    const slow=m.select({slow:true});
    const input=m.get('picture');
    input.files=[];
    input.onchange();
    slow.finish();
    await m.editor.submit();
    assert.deepEqual(m.writes.map(item=>item.imageData),[undefined]);
});

test('商品图片校验期间禁止保存，换图或移除后忽略旧解码结果',async ()=>{
    const m=await pictureEditor();
    const old=m.select({slow:true});
    await m.editor.submit();
    assert.equal(m.writes.length,0);
    const latest=m.select({type:'image/jpeg',width:4096,height:2000});
    old.finish();
    assert.equal(m.get('preview').src,latest.url);
    const slow=m.select({slow:true});
    m.select({size:2097153});
    slow.finish();
    assert.equal(m.save.disabled,true);
    m.get('remove-image').click();
    assert.equal(m.error.textContent,'');
    const removed=m.select({slow:true});
    m.get('remove-image').click();
    removed.finish();
    assert.equal(m.get('preview-box').hidden,true);
    await m.editor.submit();
    assert.deepEqual(m.writes.map(item=>item.imageData),['']);
});

test('GG-034 商家首屏目录 503 后不开流，恢复后仅一条连接，返回页面失败也不重连',async () => {
    let offline=true;
    const m = await merchant(()=>batch([all[0]]),'#products',{useLive:true,read:({path})=>{
        if (path===lightweight && offline) return json({},503);
        if (path==='/api/merchant/conversations/unread') return json({unreadCount:4});
    }});
    assert.equal(m.get('manage').hidden,true);
    const retry = m.get('message').querySelector('button');
    assert.ok(retry,'首屏失败时管理区内的刷新按钮不可见，应在提示旁提供重试');
    assert.equal(m.sources.length,0);
    offline=false;
    await retry.click();
    await settle();
    assert.equal(m.get('manage').hidden,false);
    assert.equal(m.sources.length,1);
    m.source().onopen();
    await m.tick();
    assert.equal(m.get('desk-unread').textContent,'4');
    assert.deepEqual(m.ids(),[1]);
    m.window.dispatchEvent(new Event('pagehide'));
    offline=true;
    m.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    await settle();
    await m.tick(30000);
    assert.equal(m.get('manage').hidden,true);
    assert.equal(m.sources.length,1);
    assert.equal(m.source(),undefined);
    assert.ok(m.calls.every(c=>(c.options.method ?? 'GET')==='GET'));
    assert.ok(m.calls.filter(c=>c.pathname!=='/api/me').every(c=>c.options.headers['X-Expected-User']==='7'));
});

test('GG-034 商家返回页面恢复后，离页前的旧目录迟到 503 不显示重试或覆盖新列表',async () => {
    let release;
    const m = await merchant(()=>batch([all[1]]),'#products',{useLive:true,read:({path})=>{
        if (path===lightweight && !release) return new Promise(resolve=>{ release=resolve; });
    }});
    m.window.dispatchEvent(new Event('pagehide'));
    m.window.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    await settle();
    assert.equal(m.get('manage').hidden,false);
    assert.deepEqual(m.ids(),[2]);
    const message = m.get('message').textContent;
    release(json({},503));
    await settle();
    assert.equal(m.get('message').textContent,message);
    assert.equal(m.get('message').querySelector('button'),null);
    assert.deepEqual(m.ids(),[2]);
    assert.equal(m.sources.length,1);
});

test('商品管理直接进入、翻页和刷新只取轻目录与当前页，库存流水改用完整的下拉选项',async () => {
    const m = await merchant(({params}) => params.get('page') === '2' ? batch([all[20]],21,2) : batch(all.slice(0,20),21));
    assert.ok(m.calls.some(c=>c.path === lightweight));
    assert.deepEqual(m.queries(),[{page:'1',pageSize:'20'}]);
    assert.equal(m.control('prev').disabled,true);
    assert.match(m.control('info').textContent,/21/);
    assert.equal(m.list.children.length,20);
    await m.control('next').click();
    assert.deepEqual(m.ids(),[21]);
    assert.equal(m.control('next').disabled,true);
    assert.equal(m.control('prev').disabled,false);
    await m.get('refresh').click();
    await settle();
    assert.deepEqual(m.queries().at(-1),{page:'2',pageSize:'20'});
    await m.live();
    assert.deepEqual(m.queries().at(-1),{page:'2',pageSize:'20'});
    assert.ok(!m.calls.some(c=>c.path === catalog));
    await m.navigate('#inventory');
    assert.equal(m.get('log-product').children.length,22);
    assert.match(m.get('log-product').textContent,/茶杯21/);
    await m.navigate('#overview');
    assert.match(m.get('overview').textContent,/待发货/);
    assert.ok(m.calls.filter(c=>c.pathname !== '/api/me').every(c=>c.options.headers['X-Expected-User'] === '7'));
});

test('缺货待办、名称与编号搜索及状态切换均交服务端，跳页和清除筛选同步地址',async () => {
    const m = await merchant(({params}) => batch([product(28,{status:'BLOCKED',blocked:1,blockReason:'需核对资料'})],48,
        Number(params.get('page'))),'#products?state=SOLD_OUT&page=2');
    assert.deepEqual(m.queries(),[{page:'2',pageSize:'20',state:'SOLD_OUT'}]);
    assert.equal(m.control('state').value,'SOLD_OUT');
    m.control('keyword').value = ' 杯+茶 & 水 ';
    await m.control('filter').submit();
    assert.deepEqual(m.queries().at(-1),{page:'1',pageSize:'20',state:'SOLD_OUT',keyword:'杯+茶 & 水'});
    m.control('page').value = '3';
    await m.control('jump').submit();
    assert.equal(m.queries().at(-1).page,'3');
    m.control('keyword').value = '28';
    for (const state of ['ON_SALE','OFF_SHELF','BLOCKED']) {
        m.control('state').value = state;
        await m.control('state').onchange();
        assert.deepEqual(m.queries().at(-1),{page:'1',pageSize:'20',keyword:'28',state});
    }
    assert.match(m.location.hash,/keyword=28/);
    assert.match(m.list.textContent,/需核对资料/);
    assert.equal(m.list.querySelector('.visibility').disabled,true);
    await m.control('clear').click();
    assert.equal(m.location.hash,'#products');
    assert.deepEqual(m.queries().at(-1),{page:'1',pageSize:'20'});
});

test('实时更新恢复已缩短的末页，旧筛选慢响应不能覆盖新页，断网可以重试',async () => {
    let fewer = false,fail = false,finish;
    const m = await merchant(({params}) => {
        if (params.get('keyword') === '慢') return new Promise(resolve=>finish=resolve);
        if (fail) throw new TypeError('fetch failed');
        if (params.get('page') === '2') return fewer ? batch([],20,2) : batch([product(21)],21,2);
        return batch(all.slice(0,20),20);
    },'#products?page=2');
    assert.deepEqual(m.ids(),[21]);
    fewer = true;
    await m.live();
    await settle();
    assert.equal(m.queries().at(-1).page,'1');
    assert.equal(m.ids()[0],1);
    m.control('keyword').value = '慢';
    const slow = m.control('filter').submit();
    await m.control('clear').click();
    finish(batch([product(57)]));
    await slow;
    assert.equal(m.ids()[0],1);
    fail = true;
    await m.control('filter').submit();
    assert.equal(m.control('retry').hidden,false);
    fail = false;
    await m.control('retry').click();
    assert.equal(m.control('retry').hidden,true);
    assert.equal(m.ids()[0],1);
});

test('实时退页只更新已提交筛选的页码，保留搜索和编辑草稿，库存调整占用时暂缓',async () => {
    let fewer = false;
    const m = await merchant(({params}) => {
        if (params.get('page') === '2') return fewer ? batch([],20,2) : batch([product(21)],21,2);
        return batch(all.slice(0,20));
    },'#products?keyword=茶&state=ON_SALE&page=2');
    m.list.querySelector('.edit').click();
    m.editor.elements.description.value = '商品编辑草稿';
    const {delta,reason} = m.list.querySelector('.adjust').elements;
    delta.value = '4';
    reason.value = '门店补货';
    delta.oninput();
    const keyword = m.control('keyword');
    keyword.focus();
    keyword.value = ' 玻璃杯+杯盖 ';
    fewer = true;
    assert.equal(await m.live(),false);
    assert.deepEqual(m.ids(),[21]);
    assert.equal(m.list.querySelector('.adjust').elements.reason.value,'门店补货');
    delta.value = reason.value = '';
    delta.oninput();
    await m.live();
    await settle();
    assert.deepEqual(m.ids(),Array.from({length:20},(_,i)=>i+1));
    assert.deepEqual(m.queries().at(-1),{page:'1',pageSize:'20',keyword:'茶',state:'ON_SALE'});
    assert.equal(decodeURIComponent(m.location.hash),'#products?keyword=茶&state=ON_SALE');
    assert.equal(m.editor.elements.description.value,'商品编辑草稿');
    assert.equal(m.document.activeElement,keyword);
    assert.equal(keyword.value,' 玻璃杯+杯盖 ');
    await m.control('filter').submit();
    assert.deepEqual(m.queries().at(-1),{page:'1',pageSize:'20',keyword:'玻璃杯+杯盖',state:'ON_SALE'});
});

test('编辑回填纯文本，实时刷新保留草稿，版本冲突按编号重读，保存和新增均带详情',async () => {
    const writes = [];
    let current = product(1,{description:'<b>瓷器</b>\n耐热',hasImage:true});
    const m = await merchant(({pathname,options}) => {
        if (pathname === pages) return batch([current]);
        writes.push([pathname,options.method,JSON.parse(options.body)]);
        return writes.length === 1 ? json({detail:'版本冲突'},409) : json(null,204);
    });
    m.list.querySelector('.edit').click();
    const fields = m.editor.elements;
    assert.equal(fields.description?.value,'<b>瓷器</b>\n耐热');
    assert.equal(fields.specifications.value,'300 mL');
    assert.equal(fields.description.maxLength,-1);
    assert.equal(fields.specifications.maxLength,-1);
    assert.match(m.get('preview').src,/products\/1\/image\?v=5$/);
    fields.description.value = '我的草稿';
    fields.specifications.value = '小号';
    current = product(1,{editVersion:6,description:'其他页面更新'});
    await m.live();
    assert.equal(fields.description.value,'我的草稿');
    await m.editor.submit();
    await settle();
    assert.equal(m.get('reload-product').hidden,false);
    assert.equal(fields.specifications.value,'小号');
    assert.equal(writes[0][2].editVersion,5);
    await m.get('reload-product').click();
    assert.equal(m.queries().at(-1).keyword,'1');
    assert.equal(fields.description.value,'其他页面更新');
    fields.description.value = '两行\n文本';
    fields.specifications.value = '';
    await m.editor.submit();
    await settle();
    assert.deepEqual(writes[1],['/api/merchant/products/1','PUT',{
        productName:'茶杯1',categoryId:2,unitPrice:26.8,editVersion:6,description:'两行\n文本',specifications:''
    }]);
    current = product(1,{description:null,specifications:null});
    await m.live();
    m.list.querySelector('.edit').click();
    assert.equal(fields.description.value,'');
    assert.equal(fields.specifications.value,'');
    m.get('new-product').click();
    Object.assign(fields.productName,{value:'新杯'});
    fields.unitPrice.value = '15.00';
    fields.categoryId.value = '2';
    fields.description.value = '带盖';
    fields.specifications.value = '500ml';
    await m.editor.submit();
    await settle();
    assert.deepEqual(writes[2],['/api/merchant/products','POST',{
        productName:'新杯',categoryId:2,unitPrice:'15.00',description:'带盖',specifications:'500ml'
    }]);
    assert.ok(!m.calls.some(c=>c.path === catalog));
});

test('库存调整草稿随商品隔离，翻页和实时推送后保留，提交成功清除草稿并重读分页',async () => {
    let stockQty = 6;
    const m = await merchant(({pathname,params}) => {
        if (pathname.endsWith('/stock')) { stockQty=14; return json(null,204); }
        return params.get('page') === '2' ? batch([product(21)],21,2) : batch([product(1,{stockQty})],21);
    });
    assert.deepEqual(m.ids(),[1]);
    const form = () => m.list.querySelector('.adjust');
    const {delta,reason} = form().elements;
    delta.value = '4';
    reason.value = '到货';
    delta.oninput();
    reason.focus();
    stockQty = 10;
    await m.live();
    assert.equal(m.document.activeElement,reason);
    assert.equal(form().elements.reason,reason);
    await m.control('next').click();
    assert.equal(form().elements.delta.value,'');
    await m.control('prev').click();
    assert.equal(form().elements.delta.value,'4');
    assert.equal(form().elements.reason.value,'到货');
    await form().submit();
    assert.equal(form().elements.delta.value,'');
    assert.match(m.list.textContent,/库存\s*14/);
    const post = m.calls.find(c=>c.options.method === 'POST');
    assert.equal(post.path,'/api/merchant/products/1/stock');
    assert.equal(JSON.parse(post.options.body).delta,'4');
    assert.ok(!m.calls.some(c=>c.path === catalog));
});

test('分页回读发现商家权限丢失后隐藏管理区并清理原店铺商品和编辑草稿',async () => {
    let allowed = true;
    const m = await merchant(() => allowed ? batch([product(8)]) : json({},403));
    m.list.querySelector('.edit').click();
    m.editor.elements.description.value = '原店铺的未保存资料';
    allowed = false;
    await m.live();
    assert.equal(m.get('manage').hidden,true);
    assert.equal(m.get('login').hidden,false);
    assert.equal(m.list.children.length,0);
    assert.equal(m.editor.elements.description.value,'');
});

test('按在售筛选下架末页唯一商品，保留筛选并回到有效页，后来的实时信号不得覆盖手动翻页',async () => {
    let removed = false,finish;
    const m = await merchant(({pathname,params,options}) => {
        if (pathname.endsWith('/visibility')) { removed=true; return json(null,204); }
        if (!options.method) return new Promise(resolve=>finish=resolve);
        return params.get('page') === '2' ? removed ? batch([],20,2) : batch([product(21)],21,2) :
            batch(all.slice(0,20),removed ? 20 : 21);
    },'#products?state=ON_SALE');
    const slow = m.live();
    await m.control('next').click();
    finish(batch([product(5)],1));
    assert.equal(await slow,false);
    assert.deepEqual(m.ids(),[21]);
    await m.list.querySelector('.visibility').click();
    const put = m.calls.find(c=>c.options.method === 'PUT');
    assert.equal(put.path,'/api/merchant/products/21/visibility');
    assert.deepEqual(JSON.parse(put.options.body),{active:false});
    assert.deepEqual(m.queries().at(-1),{page:'1',pageSize:'20',state:'ON_SALE'});
    assert.equal(m.control('next').disabled,true);
    assert.equal(m.ids().length,20);
    assert.equal(m.location.hash,'#products?state=ON_SALE');
    assert.ok(!m.calls.some(c=>c.path === catalog));
});

test('库存调整断网后切页重试沿用原请求号，不重复调整',async () => {
    const writes = [];
    const m = await merchant(({pathname,params,options}) => {
        if (pathname.endsWith('/stock')) {
            writes.push(JSON.parse(options.body));
            if (writes.length === 1) throw new TypeError('网络中断');
            return json(null,204);
        }
        return params.get('page') === '2' ? batch([product(21)],21,2) : batch(all.slice(0,20),21);
    });
    const form = () => m.list.querySelector('.adjust');
    form().elements.delta.value = '5';
    form().elements.delta.oninput();
    await form().submit();
    await m.control('next').click();
    await m.control('prev').click();
    assert.equal(form().elements.delta.readOnly,true);
    assert.equal(form().elements.delta.value,'5');
    await form().submit();
    assert.equal(writes.length,2);
    assert.match(writes[0].requestId,/^[a-f0-9-]{36}$/);
    assert.deepEqual(writes[1],writes[0]);
    assert.equal(form().elements.delta.value,'');
});

for (const failedRead of [lightweight,pages]) {
    test('翻页返回后收到库存成功回执，回读 503 不得再次入账 '+failedRead,async () => {
        let release,fail=false,stock=6;
        const posted=[],ledger=new Set();
        const m=await merchant(({pathname,params,options})=>{
            if (pathname.endsWith('/stock')) {
                const body=JSON.parse(options.body);
                posted.push(body);
                if (!ledger.has(body.requestId)) {
                    stock+=Number(body.delta);
                    ledger.add(body.requestId);
                }
                if (posted.length===1) return new Promise(resolve=>{release=()=>resolve(json(null,204));});
                return json(null,204);
            }
            return params.get('page')==='2' ? batch([product(21)],21,2) : batch([product(1,{stockQty:stock})],21);
        });
        const original=m.context.fetch;
        let failed=0;
        m.context.fetch=async (path,options)=>{
            if (fail && (path===failedRead || path.split('?')[0]===failedRead)) {
                ++failed;
                return json({},503);
            }
            return original(path,options);
        };
        const first=m.list.querySelector('.adjust');
        first.elements.delta.value='5';
        first.elements.reason.value='新到货';
        first.elements.delta.oninput();
        const saving=first.submit();
        await settle();
        await m.control('next').click();
        await m.control('prev').click();
        const current=m.list.querySelector('.adjust');
        assert.notEqual(current,first);
        assert.equal(current.elements.delta.value,'5');
        assert.equal(current.elements.delta.readOnly,true);
        fail=true;
        release();
        await saving;
        assert.equal(failed,1);
        assert.equal(current,m.list.querySelector('.adjust'));
        assert.equal(current.querySelector('button').disabled,false);
        await current.submit();
        assert.equal(stock,11);
        assert.equal(posted.length,1);
        assert.equal(current.elements.delta.value,'');
        assert.equal(current.elements.reason.value,'');
        assert.equal(current.elements.delta.readOnly,false);
        assert.doesNotMatch(current.querySelector('button').textContent,/重试/);
        fail=false;
        await m.control('next').click();
        await m.control('prev').click();
        assert.equal(m.list.querySelector('.adjust').elements.delta.value,'');
    });
}

test('未确认的库存重试在原请求记录丢失时停止，不允许重新生成请求号',async ()=>{
    const posted=[];
    const m=await merchant(({pathname,options})=>{
        if (pathname===pages) return batch([product(1)]);
        posted.push(JSON.parse(options.body));
        throw new TypeError('回执中断');
    });
    const form=m.list.querySelector('.adjust');
    form.elements.delta.value='5';
    form.elements.delta.oninput();
    await form.submit();
    assert.equal(form.elements.delta.readOnly,true);
    m.context.sessionStorage.removeItem('stock:7:8:products/1');
    await form.submit();
    assert.equal(posted.length,1);
    assert.equal(form.querySelector('button').disabled,true);
    assert.match(form.querySelector('small').textContent,/刷新|核对/);
    await m.get('refresh').click();
    await settle();
    assert.equal(m.list.querySelector('.adjust').elements.delta.value,'');
});

test('库存回执中断后离页丢失原请求记录，返回时待确认载荷不能退回普通草稿',async ()=>{
    const posted=[];
    const m=await merchant(({pathname,params,options})=>{
        if (pathname===pages) return params.get('page')==='2' ? batch([product(21)],21,2) : batch([product(1)],21);
        posted.push(JSON.parse(options.body));
        throw new TypeError('未收到回执');
    });
    const form=m.list.querySelector('.adjust');
    form.elements.delta.value='5';
    form.elements.delta.oninput();
    await form.submit();
    await m.control('next').click();
    m.context.sessionStorage.removeItem('stock:7:8:products/1');
    await m.control('prev').click();
    const current=m.list.querySelector('.adjust');
    await current.submit();
    assert.equal(posted.length,1);
    assert.equal(current.querySelector('button').disabled,true);
    assert.match(current.querySelector('small').textContent,/核对库存流水/);
});

for (const [field,label,limit] of [['specifications','商品规格',500],['description','商品描述',2000]]) {
    test(label+'按 Unicode 码点校验，含表情的 '+limit+' 字可提交，超一字保留草稿',async ()=>{
        const writes=[];
        const m=await merchant(({pathname,options})=>{
            if (pathname===pages) return batch([product(1)]);
            writes.push({method:options.method,body:JSON.parse(options.body)});
            return json(null,204);
        });
        const creating=field==='description';
        if (creating) m.get('new-product').click();
        else m.list.querySelector('.edit').click();
        const fields=m.editor.elements;
        fields.productName.value='保留的商品名';
        fields.unitPrice.value='12';
        fields.categoryId.value='2';
        const input=fields[field];
        const valid='🍵'.repeat(limit);
        input.value=valid+'杯';
        const before=m.calls.length;
        await m.editor.submit();
        assert.equal(m.calls.length,before);
        assert.equal(input.value,valid+'杯');
        assert.equal(fields.productName.value,'保留的商品名');
        assert.equal(m.get('editor').hidden,false);
        assert.match(m.get('edit-error').textContent,new RegExp(label+'.*'+limit));
        assert.equal(m.document.activeElement,input);
        input.value=valid;
        await m.editor.submit();
        assert.equal(writes.length,1);
        assert.equal(writes[0].method,creating?'POST':'PUT');
        assert.equal(writes[0].body[field],valid);
    });
}
test('多行商品文本统一换行后校验，发送给后端的内容和本地计数字符串一致',async ()=>{
    const writes=[];
    const m=await merchant(({pathname,options})=>{
        if (pathname===pages) return batch([product(1)]);
        writes.push(JSON.parse(options.body));
        return json(null,204);
    });
    m.list.querySelector('.edit').click();
    const {description,specifications}=m.editor.elements;
    description.value='文'.repeat(1998)+'\r\n🍵';
    specifications.value='杯'.repeat(498)+'\r\n🍵 ';
    await m.editor.submit();
    assert.equal(writes.length,0);
    assert.equal(specifications.value,'杯'.repeat(498)+'\r\n🍵 ');
    specifications.value='杯'.repeat(498)+'\r\n🍵';
    await m.editor.submit();
    assert.equal(writes.length,1);
    assert.equal(writes[0].description,'文'.repeat(1998)+'\n🍵');
    assert.equal(writes[0].specifications,'杯'.repeat(498)+'\n🍵');
});
