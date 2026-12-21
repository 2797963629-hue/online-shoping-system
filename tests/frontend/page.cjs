// 只提供这些页面测试用到的 DOM 操作，真实的事件处理函数、渲染和请求逻辑由静态脚本加载。
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const root = join(__dirname,'../../src/main/resources/static');
const read = path => readFileSync(join(root,path),'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const json = (data,status=200) => ({ok:status >= 200 && status < 300,status,
    json:async () => structuredClone(data),headers:{get:() => null}});

function page(url,fetch,{useLive=false,header=false}={}) {
    const location = new URL(url,'https://test.invalid/');
    const redirects = [];
    location.replace = path => redirects.push(new URL(path,location).href);
    const window = new EventTarget();
    window.scrollTo = () => {};
    const document = new EventTarget();
    class Element extends EventTarget {
        constructor(tag,cls='') {
            super();
            this.tag = tag;
            this.className = cls;
            this.children = [];
            this.attrs = {};
            this.dataset = new Proxy({}, {set:(target,key,value) => Reflect.set(target,key,String(value))});
            this.style = {setProperty(){}};
            this.classList = {toggle(){},contains:cls => this.className.split(' ').includes(cls)};
            this.value = this.defaultValue = this.text = '';
            this.validity = {};
            this.disabled = this.hidden = false;
        }
        setAttribute(key,value) { this.attrs[key] = String(value); }
        removeAttribute(key) { delete this.attrs[key]; }
        get textContent() { return this.text + this.children.map(n => n.textContent).join(''); }
        set textContent(value) { this.replaceChildren(); this.text = String(value); }
        get firstElementChild() { return this.children[0] ?? null; }
        get lastChild() { return this.children.at(-1) ?? null; }
        get nextElementSibling() {
            const siblings = this.parent.children;
            return siblings[siblings.indexOf(this)+1] ?? null;
        }
        get isConnected() { return this.parent?.isConnected ?? Boolean(this.id); }
        remove() {
            if (!this.parent) return;
            this.parent.children.splice(this.parent.children.indexOf(this),1);
            this.parent = null;
        }
        replaceWith(node) { this.parent.insertBefore(node,this); this.remove(); }
        insertBefore(node,next) {
            if (!(node instanceof Element)) { this.text += String(node); return; }
            node.remove();
            node.parent = this;
            this.children.splice(next ? this.children.indexOf(next) : this.children.length,0,node);
        }
        append(...nodes) { for (const node of nodes) this.insertBefore(node,null); }
        prepend(node) { this.insertBefore(node,this.firstElementChild); }
        replaceChildren(...nodes) {
            for (const child of this.children) child.parent = null;
            this.children = [];
            this.text = '';
            this.append(...nodes);
        }
        contains(node) { return node === this || this.children.some(child => child.contains(node)); }
        matches(selector) {
            if (selector === '.shipping-form input') return this.tag === 'input' && this.parent.matches('.shipping-form');
            if (selector === '.step input') return this.tag === 'input' && this.parent?.matches('.step');
            if (selector === 'input:not([type=checkbox])') return this.tag === 'input' && this.type !== 'checkbox';
            if (selector === 'details[open]:not(.order-events)') return this.open && !this.matches('.order-events');
            if (selector.endsWith('[open]')) return this.open && this.matches(selector.slice(0,-6));
            if (selector === '[data-busy]') return 'busy' in this.dataset;
            if (selector === '[data-buy-id]') return 'buyId' in this.dataset;
            if (selector.startsWith('[data-product-id=')) return selector === '[data-product-id="'+this.dataset.productId+'"]';
            return selector.startsWith('.') ? this.classList.contains(selector.slice(1)) : this.tag === selector;
        }
        querySelectorAll(selector) {
            const selectors = selector.split(',');
            return this.children.flatMap(n => [
                ...(selectors.some(s => n.matches(s)) ? [n] : []), ...n.querySelectorAll(selector)
            ]);
        }
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
        click() { if (!this.disabled) return this.onclick({preventDefault(){}}); }
        submit() { return this.onsubmit({preventDefault(){}}); }
        focus() { document.activeElement = this; }
        showModal() { this.open = true; }
        close() { this.open = false; this.dispatchEvent(new Event('close')); }
        reset() {}
        scrollIntoView() {}
    }

    const ids = new Map(), tabs = [];
    const html = read(location.pathname);
    for (const [tag,name,id] of html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
        const node = new Element(name);
        node.id = id;
        node.hidden = /\bhidden\b/.test(tag);
        node.disabled = /\bdisabled\b/.test(tag);
        node.hash = tag.match(/href="(#[^"]+)"/)?.[1];
        if (/\bdata-tab\b/.test(tag)) tabs.push(node);
        ids.set(id,node);
    }
    function findId(node,id) {
        if (!node || node.id === id) return node;
        for (const child of node.children) {
            const match = findId(child,id);
            if (match) return match;
        }
    }
    const get = id => ids.get(id) || findId(ids.get('detail-body'),id);
    const extras = new Map([['.profile-fields',new Element('dl')],['.order-search input',new Element('input')]]);
    if (header) extras.set('[data-store-header]',new Element('div'));
    if (get('sales-filter')) get('sales-filter').elements = {orderId:extras.get('.order-search input')};
    if (get('auth')) get('auth').append(new Element('button','submit'));
    if (get('dialog')) get('dialog').append(get('detail-body'));
    if (get('sort')) get('sort').value = 'stock';
    Object.assign(document,{
        createElement:tag => new Element(tag),createElementNS:(_,tag) => new Element(tag),
        createTextNode:text => text,getElementById:get,
        querySelectorAll:s => s === '[data-tab]' ? tabs : s === '[data-buy-id]' ?
            [get('results'),get('detail-body')].flatMap(n => n?.querySelectorAll(s) || []) : [],
        querySelector:s => extras.get(s) || null
    });
    const history = {replaceState:(_,title,path) => { location.href = new URL(path,location).href; }};
    const context = vm.createContext({window,document,location,history,fetch,URL,URLSearchParams,AbortController,
        setTimeout(){},confirm:() => true});
    const run = (source,filename) => vm.runInContext(source,context,{filename});
    const script = file => run(read('assets/js/'+file),file);
    script('common/ui.js');
    const gogo = run('Gogo');
    if (!useLive) {
        gogo.live = (_,listener) => {
            context.live = topic => listener(new Set([topic]));
            return {request(){},stop(){}};
        };
        gogo.syncCart = () => {};
    }
    return {document,window,location,get,redirects,gogo,script,run,context,html};
}

// 页面测试使用可控的 EventSource 和时钟，执行真实的连接管理、请求和渲染。
function liveBrowser(p,random=()=>0) {
    const sources = [],timers = new Map();
    let now = 0,serial = 0;
    class Source extends EventTarget {
        constructor(url) { super(); this.url=url; sources.push(this); }
        close() { this.closed=true; }
        change(...topics) {
            this.changeStock(undefined,...topics);
        }
        changeStock(stockIds,...topics) {
            if (!topics.length) topics.push('catalog');
            this.dispatchEvent(Object.assign(new Event('change'),{data:JSON.stringify({topics,stockIds})}));
        }
    }
    Object.assign(p.context,{
        navigator:{onLine:true},EventSource:Source,
        Math:Object.assign(Object.create(Math),{random}),
        setTimeout(fn,delay) { timers.set(++serial,{at:now+delay,fn}); return serial; },
        clearTimeout(id) { timers.delete(id); }
    });
    p.window.EventSource = Source;
    async function tick(ms=120) {
        const end = now+ms;
        while (timers.size) {
            const [id,task] = [...timers].sort((a,b)=>a[1].at-b[1].at)[0];
            if (task.at > end) break;
            now = task.at;
            timers.delete(id);
            task.fn();
            await settle();
        }
        now = end;
    }
    function visible(value) {
        p.document.hidden = !value;
        p.document.dispatchEvent(new Event('visibilitychange'));
    }
    return {sources,timers,tick,visible,source:()=>sources.findLast(s=>!s.closed)};
}

module.exports = {page,read,root,json,settle,liveBrowser};
